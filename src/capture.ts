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
};

export type CaptureResult = CaptureSuccess | CaptureFailure;

type EvalResponse = { result: string; type?: string; variablesReference?: number };

const COMMAND_TEXT_REGEX = /commandText\s*[:=]\s*"((?:[^"\\]|\\.)*)"/;
const SCAN_LINES = 50;

export async function capture(uri: vscode.Uri, line: number): Promise<CaptureResult> {
  const session = vscode.debug.activeDebugSession;
  if (!session) {
    return { ok: false, error: 'ไม่มี debug session ที่กำลังรันอยู่' };
  }

  const frameId = await resolveFrameId(session);
  if (frameId === null) {
    return { ok: false, error: 'หา stack frame ไม่เจอ — ต้อง pause ที่ breakpoint ก่อน' };
  }

  const spName = await resolveSpName(uri, line, session, frameId);
  if (!spName) {
    return {
      ok: false,
      error: 'หา commandText/SP name ไม่เจอ — ตรวจว่ามี literal "commandText: \\"[schema].[sp]\\"" ใกล้ๆ',
    };
  }

  const paramVar = await resolveParamVariable(session, frameId);
  if (!paramVar) {
    return {
      ok: false,
      error: 'หา DynamicParameters ใน scope ไม่เจอ — ปรับ spDebugHelper.candidateVariableNames ใน settings',
    };
  }

  const json = await evalJsonParams(session, frameId, paramVar);
  if (!json.ok) return { ok: false, error: json.error };

  return { ok: true, spName, params: json.params, paramVar };
}

async function resolveFrameId(session: vscode.DebugSession): Promise<number | null> {
  const active = vscode.debug.activeStackItem;
  if (active && 'frameId' in active && typeof (active as { frameId?: number }).frameId === 'number') {
    return (active as { frameId: number }).frameId;
  }
  // Fallback: ask threads then stackTrace of first one
  try {
    const threadsResp = (await session.customRequest('threads')) as { threads: { id: number }[] };
    const tid = threadsResp.threads?.[0]?.id;
    if (tid === undefined) return null;
    const stResp = (await session.customRequest('stackTrace', { threadId: tid, startFrame: 0, levels: 1 })) as {
      stackFrames: { id: number }[];
    };
    return stResp.stackFrames?.[0]?.id ?? null;
  } catch {
    return null;
  }
}

async function resolveSpName(
  uri: vscode.Uri,
  line: number,
  session: vscode.DebugSession,
  frameId: number,
): Promise<string | null> {
  // 1. Static scan upward in source for `commandText: "..."` literal
  try {
    const doc = await vscode.workspace.openTextDocument(uri);
    const start = Math.max(0, line - SCAN_LINES);
    const end = Math.min(doc.lineCount, line + 5);
    const slice = doc.getText(new vscode.Range(start, 0, end, 0));
    const m = slice.match(COMMAND_TEXT_REGEX);
    if (m) return m[1];
  } catch {
    // ignore — fall through
  }

  // 2. Fallback: ask debugger to evaluate commandDefinition.CommandText
  const candidates = ['commandDefinition', 'cd', 'cmd', 'command'];
  for (const c of candidates) {
    const res = await safeEval(session, frameId, `${c}.CommandText`);
    if (res !== null) {
      // result comes back like "\"[schema].[sp]\"" — unwrap if needed
      return stripQuotes(res);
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
    if (res && res.includes('DynamicParameters')) return name;
  }
  return null;
}

async function evalJsonParams(
  session: vscode.DebugSession,
  frameId: number,
  paramVar: string,
): Promise<{ ok: true; params: CapturedParam[] } | { ok: false; error: string }> {
  const expr =
    `System.Text.Json.JsonSerializer.Serialize(` +
    `${paramVar}.ParameterNames.Select(n => new {` +
    ` Name = n,` +
    ` Value = ${paramVar}.Get<object>(n),` +
    ` Type = ${paramVar}.Get<object>(n) == null ? "null" : ${paramVar}.Get<object>(n).GetType().FullName` +
    ` }))`;

  const raw = await safeEval(session, frameId, expr);
  if (raw === null) {
    return { ok: false, error: 'ประเมิน expression ไม่สำเร็จ — debugger อาจไม่ support eval ที่จุดนี้' };
  }
  const jsonText = stripQuotes(raw);
  try {
    const parsed = JSON.parse(jsonText) as CapturedParam[];
    if (!Array.isArray(parsed)) {
      return { ok: false, error: 'JSON ที่ได้ไม่ใช่ array' };
    }
    return { ok: true, params: parsed };
  } catch (e) {
    return {
      ok: false,
      error: `parse JSON fail: ${e instanceof Error ? e.message : String(e)} (raw: ${jsonText.slice(0, 120)}...)`,
    };
  }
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
  } catch {
    return null;
  }
}

function stripQuotes(s: string): string {
  let t = s.trim();
  if (t.startsWith('"') && t.endsWith('"')) {
    t = t.slice(1, -1);
    t = t.replace(/\\"/g, '"').replace(/\\\\/g, '\\').replace(/\\n/g, '\n').replace(/\\t/g, '\t');
  }
  return t;
}
