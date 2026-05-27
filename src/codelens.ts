import * as vscode from 'vscode';

export const DEFAULT_METHOD_NAMES = [
  // standard Dapper
  'QueryAsync',
  'QueryFirstAsync',
  'QueryFirstOrDefaultAsync',
  'QuerySingleAsync',
  'QuerySingleOrDefaultAsync',
  'ExecuteAsync',
  'ExecuteScalarAsync',
  'QueryMultipleAsync',
  // empeo custom DbCommand extensions (DataServiceExtensions.cs)
  'QueryCommandToListAsync',
  'QueryCommandFirstOrDefaultAsync',
  'QueryCommandJsonAsync',
  'QueryCommandJsonToListAsync',
];

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildPattern(methods: string[]): RegExp {
  const names = methods.filter((m) => m.length > 0).map(escapeRegExp);
  const alt = names.length > 0 ? names.join('|') : DEFAULT_METHOD_NAMES.join('|');
  return new RegExp(`\\.(?:${alt})\\s*[<(]`, 'g');
}

export class SpCodeLensProvider implements vscode.CodeLensProvider {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses: vscode.Event<void> = this.emitter.event;

  refresh(): void {
    this.emitter.fire();
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const cfg = vscode.workspace.getConfiguration('spDebugHelper');
    if (!cfg.get<boolean>('showCodeLens', true)) return [];

    const showWhenNotPaused = cfg.get<boolean>('showCodeLensWhenNotPaused', false);
    const hasPausedSession = isAnySessionPaused();
    if (!showWhenNotPaused && !hasPausedSession) return [];

    const methods = cfg.get<string[]>('methodNames', DEFAULT_METHOD_NAMES);
    const pattern = buildPattern(methods);

    const text = document.getText();
    const lenses: vscode.CodeLens[] = [];
    let m: RegExpExecArray | null;
    pattern.lastIndex = 0;
    while ((m = pattern.exec(text)) !== null) {
      const startPos = document.positionAt(m.index);
      const range = new vscode.Range(startPos, startPos);
      const lens = new vscode.CodeLens(range, {
        title: hasPausedSession
          ? '🔍 Copy DECLARE+EXEC (live)'
          : '🔍 Copy DECLARE+EXEC (เริ่ม debug + pause ก่อน)',
        command: 'spDebugHelper.copyParams',
        arguments: [document.uri, startPos.line],
      });
      lenses.push(lens);
    }
    return lenses;
  }
}

let pausedThreadIds: Set<number> | null = null;
const pausedBySession = new Map<string, Set<number>>();

export function trackDebugSessionEvents(_ctx: vscode.ExtensionContext, onChange: () => void): vscode.Disposable {
  const adapterTracker = vscode.debug.registerDebugAdapterTrackerFactory('*', {
    createDebugAdapterTracker(session) {
      const sid = session.id;
      pausedBySession.set(sid, new Set());
      return {
        onDidSendMessage(msg: { type?: string; event?: string; body?: { threadId?: number; allThreadsStopped?: boolean; reason?: string } }) {
          if (msg.type !== 'event') return;
          const tids = pausedBySession.get(sid);
          if (!tids) return;
          if (msg.event === 'stopped') {
            if (msg.body?.allThreadsStopped || msg.body?.threadId === undefined) {
              tids.add(-1);
            } else {
              tids.add(msg.body.threadId);
            }
            pausedThreadIds = unionAll();
            onChange();
          } else if (msg.event === 'continued') {
            if (msg.body?.threadId !== undefined) tids.delete(msg.body.threadId);
            tids.delete(-1);
            pausedThreadIds = unionAll();
            onChange();
          } else if (msg.event === 'terminated' || msg.event === 'exited') {
            pausedBySession.delete(sid);
            pausedThreadIds = unionAll();
            onChange();
          }
        },
        onWillStopSession() {
          pausedBySession.delete(sid);
          pausedThreadIds = unionAll();
          onChange();
        },
      };
    },
  });
  return adapterTracker;
}

function unionAll(): Set<number> {
  const out = new Set<number>();
  for (const s of pausedBySession.values()) for (const id of s) out.add(id);
  return out;
}

export function isAnySessionPaused(): boolean {
  return pausedThreadIds !== null && pausedThreadIds.size > 0;
}
