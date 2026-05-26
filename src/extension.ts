import * as vscode from 'vscode';
import { SpCodeLensProvider, trackDebugSessionEvents } from './codelens';
import { capture } from './capture';
import { toTSqlDeclareExec } from './sqlGen';

export function activate(ctx: vscode.ExtensionContext): void {
  const lensProvider = new SpCodeLensProvider();

  ctx.subscriptions.push(
    vscode.languages.registerCodeLensProvider({ language: 'csharp' }, lensProvider),
    vscode.commands.registerCommand('spDebugHelper.copyParams', copyParamsCommand),
    trackDebugSessionEvents(ctx, () => lensProvider.refresh()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('spDebugHelper')) lensProvider.refresh();
    }),
  );
}

export function deactivate(): void {
  // no-op
}

async function copyParamsCommand(arg1?: vscode.Uri | unknown, arg2?: number): Promise<void> {
  const { uri, line } = await resolveTarget(arg1, arg2);
  if (!uri) {
    vscode.window.showWarningMessage('SP Debug: เปิดไฟล์ C# แล้วลองอีกครั้ง');
    return;
  }

  const result = await capture(uri, line);
  if (!result.ok) {
    vscode.window.showWarningMessage(`SP Debug: ${result.error}`);
    return;
  }

  const sql = toTSqlDeclareExec(result.spName, result.params, {
    sourceFile: vscode.workspace.asRelativePath(uri),
    sourceLine: line + 1,
  });

  await vscode.env.clipboard.writeText(sql);

  const pick = await vscode.window.showInformationMessage(
    `✓ Copy ${result.params.length} params จาก ${result.spName} แล้ว (ตัวแปร: ${result.paramVar})`,
    'แสดง preview',
  );
  if (pick === 'แสดง preview') {
    const doc = await vscode.workspace.openTextDocument({ language: 'sql', content: sql });
    await vscode.window.showTextDocument(doc);
  }
}

async function resolveTarget(
  arg1: vscode.Uri | unknown,
  arg2: number | undefined,
): Promise<{ uri: vscode.Uri | null; line: number }> {
  if (arg1 instanceof vscode.Uri && typeof arg2 === 'number') {
    return { uri: arg1, line: arg2 };
  }
  const ed = vscode.window.activeTextEditor;
  if (!ed) return { uri: null, line: 0 };
  return { uri: ed.document.uri, line: ed.selection.active.line };
}
