/**
 * Python REPL backend for RLM. The reference RLM-minimal implementation runs
 * inside a Python `exec` REPL because Python is the natural language for the
 * paper's experiments. This module provides the equivalent backend in our
 * port by spawning a long-lived `python3` subprocess and feeding it code
 * blocks via a tiny line-oriented protocol.
 *
 * It exposes the same surface as `ReplEnv` (`codeExecution`, `getVariable`)
 * so the same root loop can drive either backend — the LM only ever sees
 * the prompts and ```` ```repl ```` blocks.
 *
 * Requires `python3` (>= 3.10) on PATH. The driver script is bootstrapped
 * inline so the package has no external file dependency.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { performance } from "node:perf_hooks"
import type { LLMClient } from "./llm-client"
import type { ReplResult } from "./repl"

export interface PythonReplOptions {
  context: unknown
  subClient: LLMClient
  setupCode?: string
  perBlockTimeoutMs?: number
  subCallTimeoutMs?: number
  onSubCall?: (prompt: string) => void
  pythonBin?: string
}

const PYTHON_DRIVER = String.raw`
import sys, json, io, traceback, contextlib

# The REPL maintains a single "globals" dict across exec() calls so variables
# persist across blocks. This mirrors how Jupyter-style notebooks behave and
# matches the reference RLM-minimal Python REPL.
GLOBALS = {"__name__": "__rlm_repl__"}

def _reply(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()

def _read_request():
    # Each request is a single JSON line. EOF means the parent closed us.
    line = sys.stdin.readline()
    if not line:
        return None
    return json.loads(line)

# sub_llm calls bounce back to the parent over stdout with a special envelope.
# The parent then writes the response back as a JSON line.
class _PendingSubLLM(Exception):
    pass

def sub_llm(prompt, max_tokens=None, temperature=None):
    _reply({"type": "sub_llm", "prompt": str(prompt), "max_tokens": max_tokens, "temperature": temperature})
    response = _read_request()
    if response is None:
        raise RuntimeError("Parent closed during sub_llm call")
    if response.get("type") != "sub_llm_response":
        raise RuntimeError(f"Unexpected response while awaiting sub_llm: {response}")
    return response["text"]

llm_query = sub_llm  # alias matching the reference

def FINAL_VAR(name):
    return str(GLOBALS.get(name, f"Error: Variable '{name}' not found in REPL environment"))

GLOBALS["sub_llm"] = sub_llm
GLOBALS["llm_query"] = llm_query
GLOBALS["FINAL_VAR"] = FINAL_VAR
GLOBALS["print"] = print  # plain print captured by stdout redirect

def _exec_block(code):
    stdout = io.StringIO()
    stderr = io.StringIO()
    baseline = set(GLOBALS.keys())
    try:
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            exec(code, GLOBALS, GLOBALS)
    except Exception:
        stderr.write(traceback.format_exc())
    new_vars = sorted(k for k in GLOBALS.keys() if k not in baseline and not k.startswith("_"))
    return {"stdout": stdout.getvalue(), "stderr": stderr.getvalue(), "new_vars": new_vars}

while True:
    req = _read_request()
    if req is None:
        break
    op = req.get("type")
    if op == "exec":
        try:
            result = _exec_block(req["code"])
            _reply({"type": "exec_result", **result})
        except Exception as e:
            _reply({"type": "exec_result", "stdout": "", "stderr": str(e), "new_vars": []})
    elif op == "get_var":
        name = req.get("name", "")
        if name in GLOBALS:
            try:
                _reply({"type": "var_value", "value": repr(GLOBALS[name])})
            except Exception as e:
                _reply({"type": "var_value", "value": f"<unrepr-able: {e}>"})
        else:
            _reply({"type": "var_value", "value": None})
    elif op == "shutdown":
        _reply({"type": "ok"})
        break
    else:
        _reply({"type": "error", "message": f"unknown op: {op}"})
`

interface PendingExec {
  resolve(result: ReplResult): void
  reject(err: Error): void
  start: number
  timer: ReturnType<typeof setTimeout> | null
  stdoutAcc: string
  stderrAcc: string
  newVarsAcc: string[]
}

/**
 * Long-lived python subprocess wrapper that speaks the line-protocol defined
 * in `PYTHON_DRIVER`. We serialize exec requests so the LM's blocks run in
 * strict order, even though sub-LLM calls require an interleaved round trip.
 */
export class PythonReplEnv {
  private readonly opts: PythonReplOptions
  private readonly child: ChildProcessWithoutNullStreams
  private lineBuffer = ""
  private current: PendingExec | null = null
  private setupResolved = false
  private setupPromise: Promise<void>

  constructor(opts: PythonReplOptions) {
    this.opts = opts
    this.child = spawn(opts.pythonBin ?? "python3", ["-u", "-c", PYTHON_DRIVER], {
      stdio: ["pipe", "pipe", "pipe"],
    })
    this.child.stdout.setEncoding("utf8")
    this.child.stderr.setEncoding("utf8")
    this.child.stdout.on("data", (chunk: string) => this.onStdout(chunk))
    this.child.stderr.on("data", (chunk: string) => {
      // We forward python-side stderr (driver bugs, not user code) to the
      // node-side stderr to aid debugging. User-code stderr is captured
      // inside the driver and returned in the exec_result envelope.
      process.stderr.write(`[rlm-python-repl driver] ${chunk}`)
    })
    this.child.on("error", (err) => {
      if (this.current) this.current.reject(err)
    })

    this.setupPromise = (async () => {
      // Inject the context variable by serializing it into a JSON string and
      // having Python deserialize. We pick str over JSON if the user gave us
      // raw text so the REPL sees `context` as the exact original string.
      const contextLiteral = JSON.stringify(opts.context ?? null)
      await this.runCodeInternal(
        `import json\ncontext = json.loads(${escapeForPyLiteral(contextLiteral)})\n`,
      )
      if (opts.setupCode) await this.runCodeInternal(opts.setupCode)
      this.setupResolved = true
    })()
  }

  async codeExecution(code: string): Promise<ReplResult> {
    if (!this.setupResolved) await this.setupPromise
    return this.runCodeInternal(code)
  }

  async getVariable(name: string): Promise<string | undefined> {
    if (!this.setupResolved) await this.setupPromise
    return new Promise<string | undefined>((resolve, reject) => {
      const cleanup = () => {
        this.child.stdout.off("data", onData)
      }
      const onData = (chunk: string) => {
        this.lineBuffer += chunk
        const lines = this.lineBuffer.split("\n")
        this.lineBuffer = lines.pop() ?? ""
        for (const line of lines) {
          if (!line) continue
          let parsed: { type: string; value?: string | null } | null = null
          try {
            parsed = JSON.parse(line) as { type: string; value?: string | null }
          } catch {
            // ignore malformed lines (shouldn't happen but be defensive)
            continue
          }
          if (parsed.type === "var_value") {
            cleanup()
            resolve(parsed.value === null ? undefined : (parsed.value ?? undefined))
            return
          }
        }
      }
      this.child.stdout.on("data", onData)
      try {
        this.child.stdin.write(JSON.stringify({ type: "get_var", name }) + "\n")
      } catch (err) {
        cleanup()
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  /** Tear down the subprocess. Safe to call multiple times. */
  async close(): Promise<void> {
    if (this.child.killed) return
    try {
      this.child.stdin.write(JSON.stringify({ type: "shutdown" }) + "\n")
    } catch {
      // ignore — we're killing anyway
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.child.kill("SIGKILL")
        resolve()
      }, 1000)
      this.child.once("exit", () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  /**
   * Run a single exec block and resolve when the driver returns its result
   * (interleaving sub_llm requests as needed).
   */
  private async runCodeInternal(code: string): Promise<ReplResult> {
    if (this.current) throw new Error("PythonReplEnv: an exec is already in progress")
    const start = performance.now()
    return new Promise<ReplResult>((resolve, reject) => {
      const pending: PendingExec = {
        resolve: (result) => {
          if (pending.timer) clearTimeout(pending.timer)
          this.current = null
          resolve(result)
        },
        reject: (err) => {
          if (pending.timer) clearTimeout(pending.timer)
          this.current = null
          reject(err)
        },
        start,
        timer: null,
        stdoutAcc: "",
        stderrAcc: "",
        newVarsAcc: [],
      }
      const timeoutMs = this.opts.perBlockTimeoutMs ?? 60_000
      pending.timer = setTimeout(() => {
        pending.reject(new Error(`PythonReplEnv: block timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      this.current = pending
      try {
        this.child.stdin.write(JSON.stringify({ type: "exec", code }) + "\n")
      } catch (err) {
        pending.reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  private onStdout(chunk: string) {
    this.lineBuffer += chunk
    const lines = this.lineBuffer.split("\n")
    this.lineBuffer = lines.pop() ?? ""
    for (const line of lines) {
      if (!line) continue
      let msg: { type: string; [k: string]: unknown }
      try {
        msg = JSON.parse(line) as { type: string }
      } catch {
        continue
      }
      this.handleMessage(msg)
    }
  }

  private handleMessage(msg: { type: string; [k: string]: unknown }) {
    if (msg.type === "exec_result" && this.current) {
      const elapsed = performance.now() - this.current.start
      this.current.resolve({
        stdout: String(msg.stdout ?? ""),
        stderr: String(msg.stderr ?? ""),
        newVars: Array.isArray(msg.new_vars) ? (msg.new_vars as string[]) : [],
        executionTimeMs: elapsed,
      })
      return
    }
    if (msg.type === "sub_llm") {
      // Sub-LM bounce: we look up via the supplied client and write the
      // answer back to the driver. We do *not* fail the current exec on
      // sub-LM error; instead we send back the error string so the model
      // can decide what to do.
      const prompt = String(msg.prompt ?? "")
      const maxTokens = typeof msg.max_tokens === "number" ? (msg.max_tokens as number) : undefined
      const temperature = typeof msg.temperature === "number" ? (msg.temperature as number) : undefined
      this.opts.onSubCall?.(prompt)
      const promise = this.opts.subClient
        .completion(prompt, {
          maxTokens,
          temperature,
          timeoutMs: this.opts.subCallTimeoutMs,
        })
        .catch((err) => `Error making sub-LLM query: ${err instanceof Error ? err.message : String(err)}`)
      promise.then((text) => {
        try {
          this.child.stdin.write(JSON.stringify({ type: "sub_llm_response", text }) + "\n")
        } catch (err) {
          if (this.current) this.current.reject(err instanceof Error ? err : new Error(String(err)))
        }
      })
    }
  }
}

/**
 * Escape a JS string for inclusion as a Python `bytes`-via-literal so we
 * don't have to worry about quote/backslash handling. We embed it as a
 * b"..." literal then decode to str inside python.
 */
function escapeForPyLiteral(s: string): string {
  // Encode as UTF-8 byte literal in Python; safe regardless of the JS string
  // contents. We use `b"..."` and decode via .decode('utf-8').
  const bytes = Buffer.from(s, "utf8")
  const parts: string[] = []
  for (const byte of bytes) {
    if (byte === 0x5c) parts.push("\\\\")
    else if (byte === 0x22) parts.push('\\"')
    else if (byte >= 0x20 && byte < 0x7f) parts.push(String.fromCharCode(byte))
    else parts.push(`\\x${byte.toString(16).padStart(2, "0")}`)
  }
  return `b"${parts.join("")}".decode("utf-8")`
}
