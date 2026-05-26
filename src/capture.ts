import * as vscode from 'vscode';
import type { CapturedParam } from './sqlGen';

export type CaptureSuccess = {
  ok: true;
  spName: string;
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

  const spName = await resolveSpName(uri, line, session, frameId);
  if (!spName) {
    return {
      ok: false,
      error: 'หา commandText/SP name ไม่เจอ — ตรวจว่ามี literal commandText: "[schema].[sp]" ใกล้ๆ',
    };
  }
  log(`spName = ${spName}`);

  const paramVar = await resolveParamVariable(session, frameId);
  if (!paramVar) {
    return {
      ok: false,
      error: 'หา DynamicParameters ใน scope ไม่เจอ — ปรับ spDebugHelper.candidateVariableNames ใน settings',
    };
  }
  log(`paramVar = ${paramVar}`);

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
  return { ok: true, spName, params, paramVar };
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

async function resolveSpName(
  uri: vscode.Uri,
  line: number,
  session: vscode.DebugSession,
  frameId: number,
): Promise<string | null> {
  try {
    const doc = await vscode.workspace.openTextDocument(uri);
    const start = Math.max(0, line - SCAN_LINES);
    const end = Math.min(doc.lineCount, line + 5);
    const slice = doc.getText(new vscode.Range(start, 0, end, 0));
    const m = slice.match(COMMAND_TEXT_REGEX);
    if (m) {
      log(`static-scan found commandText: "${m[1]}"`);
      return m[1];
    }
  } catch (e) {
    log(`static scan failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  for (const c of ['commandDefinition', 'cd', 'cmd', 'command']) {
    const res = await safeEval(session, frameId, `${c}.CommandText`);
    if (res !== null && !looksLikeEvalGarbage(res)) {
      log(`eval ${c}.CommandText → ${res}`);
      return stripDebuggerString(res);
    }
  }
  return null;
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
    if (res.includes('DynamicParameters')) return name;
  }
  return null;
}

async function fetchParameterNames(
  session: vscode.DebugSession,
  frameId: number,
  paramVar: string,
): Promise<{ ok: true; names: string[] } | { ok: false; error: string; details?: string }> {
  const expr = `string.Join("${NAME_DELIMITER}", ${paramVar}.ParameterNames)`;
  const raw = await safeEval(session, frameId, expr);
  if (raw === null) {
    return { ok: false, error: 'อ่าน ParameterNames ไม่สำเร็จ — eval failed' };
  }
  if (looksLikeEvalGarbage(raw)) {
    return {
      ok: false,
      error: 'debugger ไม่ยอม evaluate string.Join บน ParameterNames',
      details: raw,
    };
  }
  const joined = stripDebuggerString(raw);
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

  const valueExpr = `System.Text.Json.JsonSerializer.Serialize(${paramVar}.Get<object>("${safeName}"))`;
  const valueRaw = await safeEval(session, frameId, valueExpr);

  if (valueRaw !== null && !looksLikeEvalGarbage(valueRaw)) {
    const jsonStr = stripDebuggerString(valueRaw);
    try {
      const parsed = JSON.parse(jsonStr);
      return { ok: true, value: parsed, type };
    } catch (e) {
      log(`JSON.parse failed for "${name}": ${e instanceof Error ? e.message : String(e)} (raw=${jsonStr.slice(0, 200)})`);
      // fall through to ToString fallback
    }
  } else {
    log(`Serialize fallback for "${name}": ${valueRaw?.slice(0, 200) ?? '(null)'}`);
  }

  // Fallback: ToString()
  const toStringExpr = `${paramVar}.Get<object>("${safeName}").ToString()`;
  const tsRaw = await safeEval(session, frameId, toStringExpr);
  if (tsRaw === null || looksLikeEvalGarbage(tsRaw)) {
    return { ok: false, error: `อ่าน value ของ "${name}" ไม่สำเร็จ (ทั้ง Serialize และ ToString fail)` };
  }
  return { ok: true, value: stripDebuggerString(tsRaw), type };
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
