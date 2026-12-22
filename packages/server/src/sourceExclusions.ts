/** Shared fail-closed source boundary: file names are machine data, never prose routing. */
const privateSourcePart = /^(?:\.env(?:\..*)?|\.git|\.ssh|\.aws|\.azure|\.docker|\.codex|\.claude|\.gemini|\.antigravity|\.kube|\.config|\.npmrc|\.netrc|\.pypirc|\.dockercfg|\.git-credentials|\.yarnrc.*|node_modules|vendor|id_(?:rsa|ed25519|ecdsa).*|.*\.(?:pem|key|p12|pfx|sqlite3?|db)|(?:credentials|secrets)(?:\..*)?)$/i; // keyword-ok: secret-bearing file names and extensions
export const isPrivateSourcePart = (part: string): boolean => privateSourcePart.test(part);
