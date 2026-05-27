import * as vscode from 'vscode';
import { SpCodeLensProvider, trackDebugSessionEvents } from './codelens';
import { capture, setLogChannel } from './capture';
import { toTSqlDeclareExec } from './sqlGen';

let outputChannel: vscode.OutputChannel;

export function activate(ctx: vscode.ExtensionContext): void {
  outputChannel = vscode.window.createOutputChannel('SP Debug Helper');
  setLogChannel(outputChannel);
  outputChannel.appendLine('SP Debug Helper activated');

  const lensProvider = new SpCodeLensProvider();

  ctx.subscriptions.push(
    outputChannel,
    vscode.languages.registerCodeLensProvider({ language: 'csharp' }, lensProvider),
    vscode.commands.registerCommand('spDebugHelper.copyParams', copyParamsCommand),
    vscode.commands.registerCommand('spDebugHelper.showLog', () => outputChannel.show(true)),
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
    if (result.details) {
      outputChannel.appendLine('--- error details ---');
      outputChannel.appendLine(result.details);
      outputChannel.appendLine('---------------------');
    }
    const pick = await vscode.window.showWarningMessage(
      `SP Debug: ${result.error}`,
      'ดู log',
    );
    if (pick === 'ดู log') outputChannel.show(true);
    return;
  }

  const sql = toTSqlDeclareExec(result.spName, result.params, {
    sourceFile: vscode.workspace.asRelativePath(uri),
    sourceLine: line + 1,
    commandType: result.commandType,
  });

  await vscode.env.clipboard.writeText(sql);

  const kind = result.commandType === 'Text' ? 'SQL (Text)' : 'SP';
  const shortName =
    result.commandType === 'Text'
      ? result.spName.replace(/\s+/g, ' ').trim().slice(0, 60) + (result.spName.length > 60 ? '…' : '')
      : result.spName;
  const pick = await vscode.window.showInformationMessage(
    `✓ Copy ${result.params.length} params จาก ${kind} ${shortName} แล้ว (ตัวแปร: ${result.paramVar})`,
    'แสดง preview',
    'ดู log',
  );
  if (pick === 'แสดง preview') {
    const doc = await vscode.workspace.openTextDocument({ language: 'sql', content: sql });
    await vscode.window.showTextDocument(doc);
  } else if (pick === 'ดู log') {
    outputChannel.show(true);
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
