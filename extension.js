// WSI Viewer: a read-only custom editor for whole-slide images.
// Each open editor starts server/wsi_server.py (OpenSlide) on 127.0.0.1 and
// the webview shows its Deep Zoom tiles with OpenSeadragon.

const vscode = require('vscode');
const cp = require('child_process');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const os = require('os');

const VIEW_TYPES = ['wsiViewer.slide', 'wsiViewer.tiff'];
const START_TIMEOUT_MS = 120000;
const SIDEBAR_WIDTH_KEY = 'wsiViewer.sidebarWidth';

function activate(context) {
  const provider = new SlideEditorProvider(context);
  for (const viewType of VIEW_TYPES) {
    context.subscriptions.push(
      vscode.window.registerCustomEditorProvider(viewType, provider, {
        webviewOptions: { retainContextWhenHidden: true },
        supportsMultipleEditorsPerDocument: true,
      })
    );
  }
  context.subscriptions.push(
    vscode.commands.registerCommand('wsiViewer.openWith', (uri) => {
      uri = uri || vscode.window.activeTextEditor?.document.uri;
      if (!uri) return;
      const isTiff = /\.tiff?$/i.test(uri.path);
      return vscode.commands.executeCommand('vscode.openWith', uri, isTiff ? 'wsiViewer.tiff' : 'wsiViewer.slide');
    }),
    vscode.commands.registerCommand('wsiViewer.selectInterpreter', async () => {
      const current = vscode.workspace.getConfiguration('wsiViewer').get('pythonPath') || undefined;
      if (await selectInterpreter(undefined, current)) {
        vscode.window.showInformationMessage('WSI Viewer: interpreter updated. Click Retry in any open slide tab, or reopen it.');
      }
    })
  );
}

class SlideEditorProvider {
  constructor(context) {
    this.context = context;
  }

  openCustomDocument(uri) {
    return { uri, dispose() {} };
  }

  resolveCustomEditor(document, panel) {
    const session = new SlideSession(this.context, document.uri, panel);
    panel.onDidDispose(() => session.dispose());
    session.start();
  }
}

class SlideSession {
  constructor(context, uri, panel) {
    this.context = context;
    this.uri = uri;
    this.panel = panel;
    this.proc = undefined;
    this.python = undefined;
    this.disposed = false;
    this.mediaRoot = vscode.Uri.joinPath(context.extensionUri, 'media');
    panel.webview.onDidReceiveMessage((msg) => this.onMessage(msg));
  }

  async start() {
    this.stopServer();
    const webview = this.panel.webview;
    webview.options = { enableScripts: true, localResourceRoots: [this.mediaRoot] };
    webview.html = this.statusHtml('Opening slide…', '');

    if (this.uri.scheme !== 'file') {
      webview.html = this.errorHtml({ error: 'not_file', message: `Only files on disk can be opened (got a "${this.uri.scheme}:" URI).` });
      return;
    }

    try {
      this.python = await resolvePython(this.uri);
      const result = await this.startServer();
      if (this.disposed) return;
      webview.options = {
        enableScripts: true,
        localResourceRoots: [this.mediaRoot],
        portMapping: [{ webviewPort: result.port, extensionHostPort: result.port }],
      };
      webview.html = this.viewerHtml(result.port, result.token);
    } catch (err) {
      if (this.disposed) return;
      const info = err && err.error ? err : { error: 'start_failed', message: String(err && err.message || err) };
      webview.html = this.errorHtml(info);
      if ((info.error === 'no_python' || info.error === 'missing_openslide') && !pythonExtensionInstalled()) {
        offerPythonExtension(this.context).then((changed) => { if (changed && !this.disposed) this.start(); });
      }
    }
  }

  startServer() {
    const script = path.join(this.context.extensionPath, 'server', 'wsi_server.py');
    const token = crypto.randomBytes(16).toString('hex');
    const quality = vscode.workspace.getConfiguration('wsiViewer').get('jpegQuality', 85);
    const proc = cp.spawn(this.python, ['-u', script, '--slide', this.uri.fsPath, '--token', token, '--quality', String(quality)], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = proc;

    return new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };
      const timer = setTimeout(() => {
        finish(reject, { error: 'timeout', message: 'The slide server did not start within 2 minutes.' + tail(stderr) });
        proc.kill();
      }, START_TIMEOUT_MS);

      proc.on('error', (e) => {
        finish(reject, {
          error: e.code === 'ENOENT' ? 'no_python' : 'start_failed',
          message: e.code === 'ENOENT' ? `Python was not found at "${this.python}".` : e.message,
        });
      });
      proc.stderr.on('data', (d) => { stderr += d.toString(); });
      proc.stdout.on('data', (d) => {
        stdout += d.toString();
        const nl = stdout.indexOf('\n');
        if (nl < 0) return;
        let msg;
        try { msg = JSON.parse(stdout.slice(0, nl)); } catch { msg = { error: 'start_failed', message: stdout.slice(0, nl) }; }
        if (msg.port) finish(resolve, { port: msg.port, token });
        else finish(reject, msg);
      });
      proc.on('exit', (code) => {
        finish(reject, { error: 'start_failed', message: `The slide server exited (code ${code}).` + tail(stderr) });
      });
    });
  }

  stopServer() {
    if (this.proc) {
      try { this.proc.stdin.end(); } catch { /* already closed */ }
      const proc = this.proc;
      setTimeout(() => { if (proc.exitCode === null) proc.kill(); }, 2000);
      this.proc = undefined;
    }
  }

  dispose() {
    this.disposed = true;
    this.stopServer();
  }

  async onMessage(msg) {
    switch (msg && msg.type) {
      case 'retry':
        return this.start();
      case 'install': {
        const terminal = vscode.window.createTerminal({ name: 'WSI Viewer: install OpenSlide' });
        terminal.show();
        terminal.sendText(`${quoteArg(this.python || 'python3')} -m pip install openslide-python openslide-bin pillow`);
        return;
      }
      case 'selectInterpreter':
        if (await selectInterpreter(this.uri, this.python)) return this.start();
        return;
      case 'openSettings':
        return vscode.commands.executeCommand('workbench.action.openSettings', 'wsiViewer.pythonPath');
      case 'sidebarWidth':
        if (Number.isFinite(msg.width)) await this.context.globalState.update(SIDEBAR_WIDTH_KEY, Math.round(msg.width));
        return;
      case 'copy':
        await vscode.env.clipboard.writeText(String(msg.text || ''));
        vscode.window.setStatusBarMessage('Copied to clipboard', 2000);
        return;
    }
  }

  // ---------- HTML ----------

  page(body, { scripts = [], port } = {}) {
    const webview = this.panel.webview;
    const nonce = crypto.randomBytes(16).toString('base64');
    const css = webview.asWebviewUri(vscode.Uri.joinPath(this.mediaRoot, 'viewer.css'));
    const server = port ? ` http://127.0.0.1:${port}` : '';
    const csp = [
      "default-src 'none'",
      `img-src ${webview.cspSource} data: blob:${server}`,
      `connect-src${server || " 'none'"}`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ');
    const tags = scripts
      .map((s) => `<script nonce="${nonce}" src="${webview.asWebviewUri(vscode.Uri.joinPath(this.mediaRoot, ...s.split('/')))}"></script>`)
      .join('\n');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
</head>
<body>
${body}
<script nonce="${nonce}">window.vscode = acquireVsCodeApi();</script>
${tags}
</body>
</html>`;
  }

  viewerHtml(port, token) {
    const config = {
      base: `http://127.0.0.1:${port}/${token}`,
      fileName: path.basename(this.uri.fsPath),
      sidebarWidth: this.context.globalState.get(SIDEBAR_WIDTH_KEY),
    };
    const body = `<div id="app" data-config="${escapeHtml(JSON.stringify(config))}"></div>`;
    return this.page(body, { scripts: ['openseadragon/openseadragon.min.js', 'viewer.js'], port });
  }

  statusHtml(title, detail) {
    return this.page(`<div class="status"><div class="spinner"></div><h2>${escapeHtml(title)}</h2><p>${escapeHtml(detail)}</p></div>`);
  }

  errorHtml(info) {
    const python = info.python || this.python || 'python3';
    let title = 'Could not open this slide';
    let help = '';
    let buttons = '<button data-msg="retry">Retry</button>';
    if (info.error === 'missing_openslide') {
      title = 'OpenSlide is not installed for this Python';
      help = `<p>The viewer uses <code>${escapeHtml(python)}</code>. Install OpenSlide into it:</p>
<pre>${escapeHtml(quoteArg(python))} -m pip install openslide-python openslide-bin pillow</pre>
<p>Or choose another interpreter that already has it, then click Retry.</p>`;
      buttons = `<button data-msg="install">Install in terminal</button>
<button data-msg="selectInterpreter" class="secondary">Select Python interpreter</button>
<button data-msg="openSettings" class="secondary">Set wsiViewer.pythonPath</button>
<button data-msg="retry" class="secondary">Retry</button>`;
    } else if (info.error === 'no_python') {
      title = 'Python not found';
      help = '<p>Select a Python interpreter or set <code>wsiViewer.pythonPath</code>, then click Retry.</p>';
      buttons = `<button data-msg="selectInterpreter">Select Python interpreter</button>
<button data-msg="openSettings" class="secondary">Set wsiViewer.pythonPath</button>
<button data-msg="retry" class="secondary">Retry</button>`;
    } else if (info.error === 'unsupported') {
      title = 'Not a slide format OpenSlide can read';
      help = '<p>For plain TIFF files, use VS Code\'s default editor instead (right-click the tab → Reopen Editor With…).</p>';
    }
    const body = `<div class="status error">
<h2>${escapeHtml(title)}</h2>
<p class="message">${escapeHtml(info.message || '')}</p>
${help}
<div class="buttons">${buttons}</div>
</div>`;
    return this.page(body, { scripts: ['error.js'] });
  }
}

async function resolvePython(resource) {
  const configured = vscode.workspace.getConfiguration('wsiViewer', resource).get('pythonPath', '').trim();
  if (configured) return configured;
  const ext = vscode.extensions.getExtension('ms-python.python');
  if (ext) {
    try {
      if (!ext.isActive) await ext.activate();
      const envs = ext.exports && ext.exports.environments;
      const active = envs && envs.getActiveEnvironmentPath && envs.getActiveEnvironmentPath(resource);
      if (active && active.path) {
        const resolved = envs.resolveEnvironment ? await envs.resolveEnvironment(active) : undefined;
        const exe = resolved && resolved.executable && resolved.executable.uri && resolved.executable.uri.fsPath;
        return exe || active.path;
      }
    } catch {
      // fall through to the default
    }
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

// ---------- Python extension & interpreter picking ----------

const PY_EXT = 'ms-python.python';
const DONT_ASK_KEY = 'wsiViewer.dontOfferPythonExtension';
let offeredThisSession = false;

function pythonExtensionInstalled() {
  return !!vscode.extensions.getExtension(PY_EXT);
}

// Asks once per window whether to install the Python extension.
// Resolves true when something changed that makes a retry worthwhile.
async function offerPythonExtension(context) {
  if (offeredThisSession || context.globalState.get(DONT_ASK_KEY)) return false;
  offeredThisSession = true;
  const install = 'Install Python extension';
  const choose = 'Choose interpreter…';
  const never = "Don't ask again";
  const answer = await vscode.window.showInformationMessage(
    'WSI Viewer needs a Python interpreter with OpenSlide. Install the Python extension (ms-python.python) so you can pick one of your environments?',
    install, choose, never
  );
  if (answer === install) return installPythonExtension();
  if (answer === choose) return selectInterpreter(undefined, undefined);
  if (answer === never) await context.globalState.update(DONT_ASK_KEY, true);
  return false;
}

async function installPythonExtension() {
  try {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Installing the Python extension…' },
      async () => {
        await vscode.commands.executeCommand('workbench.extensions.installExtension', PY_EXT);
        await waitFor(pythonExtensionInstalled, vscode.extensions.onDidChange, 60000);
      }
    );
  } catch (err) {
    const choose = 'Choose interpreter…';
    const answer = await vscode.window.showErrorMessage(
      `Could not install the Python extension: ${err && err.message || err}`, choose
    );
    return answer === choose ? selectInterpreter(undefined, undefined) : false;
  }
  if (!pythonExtensionInstalled()) return false;
  const pick = 'Select interpreter';
  const answer = await vscode.window.showInformationMessage(
    'Python extension installed. Select the interpreter that has OpenSlide?', pick
  );
  if (answer === pick) await runPythonExtensionPicker();
  return true;
}

function waitFor(check, onChange, timeoutMs) {
  if (check()) return Promise.resolve();
  return new Promise((resolve) => {
    const sub = onChange(() => { if (check()) done(); });
    const timer = setTimeout(done, timeoutMs);
    function done() { clearTimeout(timer); sub.dispose(); resolve(); }
  });
}

async function runPythonExtensionPicker() {
  // wsiViewer.pythonPath overrides the Python extension, so clear it first.
  const config = vscode.workspace.getConfiguration('wsiViewer');
  if (config.get('pythonPath')) await config.update('pythonPath', undefined, vscode.ConfigurationTarget.Global);
  await vscode.commands.executeCommand('python.setInterpreter');
}

// Our own picker: works with or without the Python extension.
// Resolves true when the interpreter setting changed.
async function selectInterpreter(resource, current) {
  const qp = vscode.window.createQuickPick();
  qp.title = 'WSI Viewer: Python interpreter (needs openslide-python + openslide-bin)';
  qp.placeholder = 'Looking for Python interpreters…';
  qp.matchOnDescription = true;
  qp.matchOnDetail = true;
  qp.busy = true;

  const actions = [];
  if (pythonExtensionInstalled()) {
    actions.push({ label: '$(list-selection) Use the Python extension\'s picker…', action: 'pyext' });
  } else {
    actions.push({ label: '$(cloud-download) Install the Python extension', action: 'install' });
  }
  actions.push({ label: '$(folder-opened) Browse for an interpreter…', action: 'browse' });
  actions.push({ label: '$(edit) Enter interpreter path…', action: 'enter' });

  const sep = (label) => ({ label, kind: vscode.QuickPickItemKind.Separator });
  let interpreters = [];
  const render = () => {
    qp.items = [sep('Found'), ...interpreters, sep('Other'), ...actions];
  };
  render();
  qp.show();

  findPythonCandidates(resource, current).then(async (paths) => {
    interpreters = paths.map((p) => ({ label: p, description: 'checking…', path: p }));
    render();
    await Promise.all(interpreters.map(async (item) => {
      const version = await checkOpenSlide(item.path);
      item.description = version ? `$(check) OpenSlide ${version}` : '$(close) no OpenSlide';
      item.ok = !!version;
    }));
    interpreters.sort((a, b) => (b.ok === true) - (a.ok === true));
    if (current) {
      const cur = interpreters.find((i) => i.path === current);
      if (cur) cur.detail = 'currently used';
    }
    qp.busy = false;
    qp.placeholder = interpreters.length ? 'Pick an interpreter with OpenSlide' : 'No interpreters found: browse or enter a path';
    render();
  });

  const chosen = await new Promise((resolve) => {
    qp.onDidAccept(() => { resolve(qp.selectedItems[0]); qp.hide(); });
    qp.onDidHide(() => resolve(undefined));
  });
  qp.dispose();
  if (!chosen) return false;

  let pythonPath = chosen.path;
  if (chosen.action === 'install') return installPythonExtension();
  if (chosen.action === 'pyext') {
    await runPythonExtensionPicker();
    return true;
  }
  if (chosen.action === 'browse') {
    const picked = await vscode.window.showOpenDialog({
      title: 'Select a Python interpreter (e.g. …/.venv/bin/python)',
      canSelectFiles: true, canSelectFolders: false, canSelectMany: false,
      openLabel: 'Use this Python',
    });
    pythonPath = picked && picked[0] && picked[0].fsPath;
  }
  if (chosen.action === 'enter') {
    pythonPath = await vscode.window.showInputBox({
      title: 'Python interpreter path',
      prompt: 'Full path to the python executable, e.g. /home/me/envs/wsi/bin/python',
      value: current || '',
      ignoreFocusOut: true,
    });
  }
  if (!pythonPath) return false;
  pythonPath = pythonPath.trim().replace(/^~(?=$|\/)/, os.homedir());

  const version = await checkOpenSlide(pythonPath);
  if (!version) {
    const keep = 'Use it anyway';
    const answer = await vscode.window.showWarningMessage(
      `OpenSlide could not be imported with ${pythonPath}. The viewer will offer to install it.`, keep
    );
    if (answer !== keep) return false;
  }
  await vscode.workspace.getConfiguration('wsiViewer').update('pythonPath', pythonPath, vscode.ConfigurationTarget.Global);
  return true;
}

function checkOpenSlide(python) {
  return new Promise((resolve) => {
    let out = '';
    let proc;
    try {
      proc = cp.spawn(python, ['-c', 'import openslide; print(openslide.__version__)'], { windowsHide: true });
    } catch {
      return resolve(null);
    }
    const timer = setTimeout(() => { proc.kill(); resolve(null); }, 15000);
    proc.stdout.on('data', (d) => { out += d; });
    proc.on('error', () => { clearTimeout(timer); resolve(null); });
    proc.on('exit', (code) => { clearTimeout(timer); resolve(code === 0 ? out.trim() || '?' : null); });
  });
}

async function findPythonCandidates(resource, current) {
  const win = process.platform === 'win32';
  const exeIn = (dir) => (win ? [path.join(dir, 'python.exe'), path.join(dir, 'Scripts', 'python.exe')] : [path.join(dir, 'bin', 'python3'), path.join(dir, 'bin', 'python')]);
  const candidates = [];
  if (current) candidates.push(current);

  // Environments inside the workspace (up to 3 folders deep), e.g. experiments/x/.venv
  const roots = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
  if (resource && resource.fsPath) roots.push(path.dirname(resource.fsPath));
  const envNames = new Set(['.venv', 'venv', 'env', '.env', '.conda']);
  const skip = new Set(['node_modules', '.git', '__pycache__']);
  const walk = async (dir, depth) => {
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory() || skip.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (envNames.has(e.name)) candidates.push(...exeIn(full));
      else if (depth > 0 && !e.name.startsWith('.')) await walk(full, depth - 1);
    }
  };
  for (const r of roots) await walk(r, 3);

  // Conda / mamba / pyenv
  const home = os.homedir();
  if (process.env.CONDA_PREFIX) candidates.push(...exeIn(process.env.CONDA_PREFIX));
  if (process.env.VIRTUAL_ENV) candidates.push(...exeIn(process.env.VIRTUAL_ENV));
  for (const base of ['miniconda3', 'anaconda3', 'miniforge3', 'mambaforge', 'micromamba', '.conda', '.local/share/mamba']) {
    const root = path.join(home, base);
    candidates.push(...exeIn(root));
    try {
      for (const e of await fs.promises.readdir(path.join(root, 'envs'))) candidates.push(...exeIn(path.join(root, 'envs', e)));
    } catch { /* not there */ }
  }
  try {
    const pyenv = path.join(home, '.pyenv', 'versions');
    for (const e of await fs.promises.readdir(pyenv)) candidates.push(...exeIn(path.join(pyenv, e)));
  } catch { /* not there */ }

  // Everything on PATH
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const name of win ? ['python.exe'] : ['python3', 'python']) candidates.push(path.join(dir, name));
  }

  const seen = new Set();
  const result = [];
  for (const c of candidates) {
    let real;
    try {
      await fs.promises.access(c, fs.constants.X_OK);
      real = await fs.promises.realpath(c);
    } catch { continue; }
    // venvs symlink to their base Python, so de-duplicate on the env folder + real target
    const key = path.dirname(path.dirname(c)) + '|' + real;
    if (seen.has(key) || seen.has(c)) continue;
    seen.add(key);
    seen.add(c);
    result.push(c);
    if (result.length >= 40) break;
  }
  return result;
}

function tail(text) {
  const t = text.trim();
  return t ? '\n' + t.split('\n').slice(-6).join('\n') : '';
}

function quoteArg(s) {
  return /[\s"'$`\\]/.test(s) ? `"${s.replace(/(["$`\\])/g, '\\$1')}"` : s;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function deactivate() {}

module.exports = { activate, deactivate };
