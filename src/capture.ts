import * as vscode from 'vscode';
import type { CapturedParam, SpCommandType } from './sqlGen';

export type CaptureSuccess = {
  ok: true;
  spName: string;
  commandType: SpCommandType;
  params: CapturedParam[];
  paramVar: string;
};

export type CaptureFailure = {
  ok: false;
  error: string;
  details?: string;
};

export type CaptureResult = CaptureSuccess | CaptureFailure;

type EvalResponse = { result: string; type?: string; variablesReference?: number };

const COMMAND_TEXT_REGEX = /commandText\s*[:=]\s*"((?:[^"\\]|\\.)*)"/;
const SCAN_LINES = 50;

const NAME_DELIMITER = ',';

let logChannel: vscode.OutputChannel | null = null;
export function setLogChannel(c: vscode.OutputChannel): void {
  logChannel = c;
}
function log(line: string): void {
  logChannel?.appendLine(line);
}

export async function capture(uri: vscode.Uri, line: number): Promise<CaptureResult> {
  log(`--- capture invoked at ${uri.fsPath}:${line + 1} ---`);

  const session = vscode.debug.activeDebugSession;
  if (!session) {
    return { ok: false, error: 'ไม่มี debug session ที่กำลังรันอยู่' };
  }

  const frameId = await resolveFrameId(session);
  if (frameId === null) {
    return { ok: false, error: 'หา stack frame ไม่เจอ — ต้อง pause ที่ breakpoint ก่อน' };
  }
  log(`frameId = ${frameId}`);

  const command = await resolveCommand(uri, line, session, frameId);
  if (!command) {
    return {
      ok: false,
      error: 'หา commandText/SP name ไม่เจอ — ตรวจว่ามี literal commandText: "[schema].[sp]" ใกล้ๆ หรือ pause ที่ commandDefinition ในสโคป',
    };
  }
  const { commandText: spName, commandType } = command;
  log(`commandText = ${spName} (commandType=${commandType})`);

  const paramVar = await resolveParamVariable(session, frameId);
  if (!paramVar) {
    return {
      ok: false,
      error: 'หา DynamicParameters ใน scope ไม่เจอ — ปรับ spDebugHelper.candidateVariableNames ใน settings',
    };
  }
  log(`paramVar = ${paramVar} (accessor)`);

  const namesResult = await fetchParameterNames(session, frameId, paramVar);
  if (!namesResult.ok) return namesResult;
  log(`names = ${JSON.stringify(namesResult.names)}`);

  const params: CapturedParam[] = [];
  for (const name of namesResult.names) {
    const v = await fetchParamValueAndType(session, frameId, paramVar, name);
    if (!v.ok) {
      return {
        ok: false,
        error: `อ่าน param "${name}" ไม่สำเร็จ`,
        details: v.error,
      };
    }
    params.push({ Name: name, Value: v.value, Type: v.type });
  }

  log(`captured ${params.length} params successfully`);
  return { ok: true, spName, commandType, params, paramVar };
}

async function resolveFrameId(session: vscode.DebugSession): Promise<number | null> {
  const active = vscode.debug.activeStackItem;
  if (active && 'frameId' in active && typeof (active as { frameId?: number }).frameId === 'number') {
    return (active as { frameId: number }).frameId;
  }
  try {
    const threadsResp = (await session.customRequest('threads')) as { threads: { id: number }[] };
    const tid = threadsResp.threads?.[0]?.id;
    if (tid === undefined) return null;
    const stResp = (await session.customRequest('stackTrace', {
      threadId: tid,
      startFrame: 0,
      levels: 1,
    })) as { stackFrames: { id: number }[] };
    return stResp.stackFrames?.[0]?.id ?? null;
  } catch (e) {
    log(`resolveFrameId error: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

type ResolvedCommand = { commandText: string; commandType: SpCommandType };

async function resolveCommand(
  uri: vscode.Uri,
  line: number,
  session: vscode.DebugSession,
  frameId: number,
): Promise<ResolvedCommand | null> {
  // 1. DAP eval — source of truth at a paused breakpoint, and the only way to get CommandType.
  //    Note: at the call site `cmd.CommandText` is still empty (set inside the extension
  //    method); the resolved value lives on `commandDefinition`, which is tried first.
  for (const c of ['commandDefinition', 'cd', 'cmd', 'command']) {
    const textRes = await safeEval(session, frameId, `${c}.CommandText`);
    if (textRes === null || looksLikeEvalGarbage(textRes)) continue;
    const commandText = stripDebuggerString(textRes);
    if (commandText.trim().length === 0) continue;

    const typeRes = await safeEval(session, frameId, `${c}.CommandType`);
    const commandType = parseCommandType(typeRes);
    log(`eval ${c}.CommandText → ${commandText} (CommandType raw=${typeRes ?? 'null'} → ${commandType})`);
    return { commandText, commandType };
  }

  // 2. Static-scan fallback — literal `commandText: "..."` implies a stored procedure.
  try {
    const doc = await vscode.workspace.openTextDocument(uri);
    const start = Math.max(0, line - SCAN_LINES);
    const end = Math.min(doc.lineCount, line + 5);
    const slice = doc.getText(new vscode.Range(start, 0, end, 0));
    const m = slice.match(COMMAND_TEXT_REGEX);
    if (m) {
      log(`static-scan found commandText: "${m[1]}" (assume StoredProcedure)`);
      return { commandText: m[1], commandType: 'StoredProcedure' };
    }
  } catch (e) {
    log(`static scan failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  return null;
}

// System.Data.CommandType: Text=1, StoredProcedure=4, TableDirect=512.
// The debugger usually renders the enum by name, but tolerate the numeric form too.
function parseCommandType(raw: string | null): SpCommandType {
  if (raw === null || looksLikeEvalGarbage(raw)) return 'unknown';
  const s = stripDebuggerString(raw).trim();
  if (/StoredProcedure/i.test(s)) return 'StoredProcedure';
  if (/\bText\b/i.test(s)) return 'Text';
  if (s === '4') return 'StoredProcedure';
  if (s === '1') return 'Text';
  return 'unknown';
}

async function resolveParamVariable(
  session: vscode.DebugSession,
  frameId: number,
): Promise<string | null> {
  const cfg = vscode.workspace.getConfiguration('spDebugHelper');
  const candidates = cfg.get<string[]>('candidateVariableNames', [
    'param',
    'dapperParam',
    'parameters',
    'dynamicParam',
    'dbParam',
    'p',
  ]);

  for (const name of candidates) {
    const res = await safeEval(session, frameId, `${name}.GetType().FullName`);
    if (res === null) continue;
    if (looksLikeEvalGarbage(res)) continue;
    if (!res.includes('DynamicParameters')) continue;

    // `name` is a DynamicParameters-ish object, but the actual Dapper `DynamicParameters`
    // (the one exposing `.ParameterNames`) may be wrapped in a private field — e.g.
    // empeo's `SafeDynamicParameters` holds it in `_inner`. Probe for the accessor that
    // actually resolves `.ParameterNames`, so both name fetching and `.Get<>()` go
    // through the same expression.
    const accessor = await resolveDynamicParamsAccessor(session, frameId, name);
    if (accessor) return accessor;
  }
  return null;
}

// Common field names a wrapper might use to hold the real Dapper DynamicParameters.
const INNER_ACCESSORS = ['_inner', 'inner', 'parameters', '_parameters', 'Parameters'];

async function resolveDynamicParamsAccessor(
  session: vscode.DebugSession,
  frameId: number,
  name: string,
): Promise<string | null> {
  const candidates = [name, ...INNER_ACCESSORS.map((f) => `${name}.${f}`)];
  for (const accessor of candidates) {
    const probe = await safeEval(session, frameId, `${accessor}.ParameterNames`);
    if (probe === null || looksLikeEvalGarbage(probe)) continue;
    if (accessor !== name) log(`resolved DynamicParameters via wrapper accessor: ${accessor}`);
    return accessor;
  }
  return null;
}

async function fetchParameterNames(
  session: vscode.DebugSession,
  frameId: number,
  paramVar: string,
): Promise<{ ok: true; names: string[] } | { ok: false; error: string; details?: string }> {
  const expr = `string.Join("${NAME_DELIMITER}", ${paramVar}.ParameterNames)`;
  // Read in full — a SP with many params can exceed the debugger's truncation limit,
  // which would silently drop the trailing parameter names.
  const joined = await evalFullString(session, frameId, expr);
  if (joined === null) {
    // Diagnostic: capture the debugger's *raw* answer for both the string.Join call
    // and the bare property, so we can tell a func-eval refusal ("target process is
    // running") apart from an overload-resolution / CS error.
    log(`fetchParameterNames failed for paramVar="${paramVar}". probing raw debugger responses:`);
    log(`  raw [${expr}] → ${await evalRaw(session, frameId, expr)}`);
    log(`  raw [${paramVar}.ParameterNames] → ${await evalRaw(session, frameId, `${paramVar}.ParameterNames`)}`);
    return {
      ok: false,
      error: 'อ่าน ParameterNames ไม่สำเร็จ — debugger ไม่ยอม evaluate string.Join',
    };
  }
  const names = joined.length === 0 ? [] : joined.split(NAME_DELIMITER);
  return { ok: true, names };
}

async function fetchParamValueAndType(
  session: vscode.DebugSession,
  frameId: number,
  paramVar: string,
  name: string,
): Promise<{ ok: true; value: unknown; type: string } | { ok: false; error: string }> {
  const safeName = name.replace(/"/g, '\\"');

  const typeExpr =
    `${paramVar}.Get<object>("${safeName}") == null ` +
    `? "null" ` +
    `: ${paramVar}.Get<object>("${safeName}").GetType().FullName`;

  const typeRaw = await safeEval(session, frameId, typeExpr);
  if (typeRaw === null || looksLikeEvalGarbage(typeRaw)) {
    return { ok: false, error: `อ่าน type ของ "${name}" ไม่สำเร็จ${typeRaw ? `: ${typeRaw.slice(0, 200)}` : ''}` };
  }
  const type = stripDebuggerString(typeRaw);

  if (type === 'null') {
    return { ok: true, value: null, type: 'null' };
  }

  // The debugger truncates long `evaluate` results (~1000 chars) — and the truncated
  // JSON string still has balanced quotes, so it parses fine but silently loses data.
  // Read it in Substring() chunks via evalFullString to get the value in full.
  const valueExpr = `System.Text.Json.JsonSerializer.Serialize(${paramVar}.Get<object>("${safeName}"))`;
  const jsonStr = await evalFullString(session, frameId, valueExpr);
  if (jsonStr !== null) {
    try {
      return { ok: true, value: JSON.parse(jsonStr), type };
    } catch (e) {
      log(`JSON.parse failed for "${name}": ${e instanceof Error ? e.message : String(e)} (len=${jsonStr.length})`);
      // fall through to ToString fallback
    }
  } else {
    log(`Serialize/chunk read failed for "${name}", trying ToString`);
  }

  // Fallback: ToString() — also read in full
  const toStringExpr = `${paramVar}.Get<object>("${safeName}").ToString()`;
  const tsFull = await evalFullString(session, frameId, toStringExpr);
  if (tsFull === null) {
    return { ok: false, error: `อ่าน value ของ "${name}" ไม่สำเร็จ (ทั้ง Serialize และ ToString fail)` };
  }
  return { ok: true, value: tsFull, type };
}

// Max chars per chunk — kept well under the debugger's evaluate-result truncation limit.
const MAX_EVAL_CHUNK = 500;

// Read a debuggee string expression in full, working around the debugger truncating
// long evaluate results. Reads `.Length` then concatenates `.Substring(i, n)` chunks.
async function evalFullString(
  session: vscode.DebugSession,
  frameId: number,
  stringExpr: string,
): Promise<string | null> {
  const lenRaw = await safeEval(session, frameId, `(${stringExpr}).Length`);
  if (lenRaw === null || looksLikeEvalGarbage(lenRaw)) {
    log(`evalFullString: .Length null/garbage for [${stringExpr.slice(0, 80)}] → ${JSON.stringify(lenRaw)}`);
    return null;
  }
  const len = Number.parseInt(stripDebuggerString(lenRaw).trim(), 10);
  if (!Number.isFinite(len) || len < 0) {
    log(`evalFullString: .Length not numeric for [${stringExpr.slice(0, 80)}] → ${JSON.stringify(lenRaw)}`);
    return null;
  }
  if (len === 0) return '';

  let out = '';
  for (let i = 0; i < len; i += MAX_EVAL_CHUNK) {
    const n = Math.min(MAX_EVAL_CHUNK, len - i);
    const part = await safeEval(session, frameId, `(${stringExpr}).Substring(${i}, ${n})`);
    if (part === null || looksLikeEvalGarbage(part)) return null;
    out += stripDebuggerString(part);
  }
  return out;
}

async function safeEval(
  session: vscode.DebugSession,
  frameId: number,
  expression: string,
): Promise<string | null> {
  try {
    const r = (await session.customRequest('evaluate', {
      expression,
      frameId,
      context: 'watch',
    })) as EvalResponse;
    return r.result ?? null;
  } catch (e) {
    log(`eval threw for [${expression.slice(0, 80)}...]: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

// Like safeEval but never swallows the outcome — returns a human-readable description
// of exactly what the debugger did (result string, or the thrown DAP error message).
// For diagnostics only.
async function evalRaw(
  session: vscode.DebugSession,
  frameId: number,
  expression: string,
): Promise<string> {
  try {
    const r = (await session.customRequest('evaluate', {
      expression,
      frameId,
      context: 'watch',
    })) as EvalResponse;
    return `result=${JSON.stringify(r.result ?? null)} (type=${r.type ?? '?'}, varsRef=${r.variablesReference ?? 0})`;
  } catch (e) {
    return `THREW: ${e instanceof Error ? e.message : String(e)}`;
  }
}

function looksLikeEvalGarbage(s: string): boolean {
  return (
    s.startsWith('Evaluation of method') ||
    s.startsWith('error CS') ||
    s.includes('<Unknown>') ||
    s.includes('threw an exception') ||
    s.includes('KeyNotFoundException') ||
    s.includes('NotSupportedException') ||
    s === 'Cannot evaluate expression'
  );
}

function stripDebuggerString(s: string): string {
  let t = s.trim();
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    t = t.slice(1, -1);
    t = t
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t');
  }
  return t;
}
