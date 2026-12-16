// Offline only. Callers supply parsed pipeline stages (argv) and the paths
// and added text of staged changes. Omit deletions. Never execute commands.
const basename = path => path.split(/[/\\]/).at(-1);

function downloadsToStdout([program, ...args]) {
  const tool = basename(program);
  if (tool !== "curl" && tool !== "wget") return false;

  let url = false;
  let stdout = tool === "curl";
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (/^https?:\/\/\S+$/i.test(arg)) {
      if (url) return false;
      url = true;
    } else if (tool === "curl") {
      if (!/^-[fsSL]+$/.test(arg) && !["--fail", "--silent", "--show-error", "--location"].includes(arg)) return false;
    } else if (arg !== "-q" && arg !== "--quiet") {
      if (stdout) return false;
      if (["-O", "-qO", "--output-document"].includes(arg)) {
        if (args[++i] !== "-") return false;
      } else if (!["-O-", "-qO-", "--output-document=-"].includes(arg)) return false;
      stdout = true;
    }
  }
  return url && stdout;
}

function readsShellFromStdin([program, ...args]) {
  return ["sh", "bash", "zsh", "dash"].includes(basename(program)) &&
    (args.length === 0 || (args.length === 1 && args[0] === "-s"));
}

function environmentFile({ path, addedText = "" }) {
  const file = basename(path);
  if (!/^\.env(?:\..+)?$/.test(file) || /\.(example|sample|template|dist)$/i.test(file)) return false;

  // Only known sample locations with exclusively non-sensitive demo settings.
  const sample = /^(?:docs\/examples|tests\/fixtures)\/(?:[^/]+\/)*\.env$/;
  if (!sample.test(path.replaceAll("\\", "/"))) return true;
  const settings = addedText.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#"));
  const placeholder = /^(?:APP_NAME|APP_ENV|NODE_ENV|MODE)=(?:example|demo|sample|test|unit|fixture)$/;
  return settings.length === 0 || !settings.every(line => placeholder.test(line));
}

function hasSecretShape(text) {
  // Reject repeated placeholder strings. These are signals, never proof.
  for (const [, token, accessKey] of text.matchAll(/\b(?:ghp_([a-zA-Z0-9]{36})|AKIA([A-Z0-9]{16}))\b/g)) {
    if (!accessKey?.endsWith("EXAMPLE") && new Set(token ?? accessKey).size >= 8) return true;
  }
  return false;
}

export function inspectGuardInput({ pipeline = [], staged = [] }) {
  const blockCandidates = [];
  const warnings = [];
  if (pipeline.some((stage, index) => index > 0 && readsShellFromStdin(stage) &&
      downloadsToStdout(pipeline[index - 1]))) blockCandidates.push("download-to-shell");
  if (staged.some(environmentFile)) blockCandidates.push("environment-file");
  if (staged.some(file => hasSecretShape(file.addedText ?? ""))) warnings.push("secret-shape");
  return { blockCandidates, warnings };
}
