import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const targets = [
  'studio/index.html',
  'worker/src/index.js',
  'AGENTS.md'
];

function stripBase64Images(content) {
  return content.replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]{128,}/g, '[BASE64_OMITTED]');
}

const chunks = [];
chunks.push(`# NLG STUDIO SNAPSHOT\nGenerated: ${new Date().toISOString()}\n`);

for (const relPath of targets) {
  const fullPath = path.join(root, relPath);
  if (!fs.existsSync(fullPath)) continue;
  const raw = fs.readFileSync(fullPath, 'utf8');
  const cleaned = relPath.endsWith('.html') ? stripBase64Images(raw) : raw;
  chunks.push(`\n${'='.repeat(80)}\nFILE: ${relPath}\n${'='.repeat(80)}\n${cleaned}\n`);
}

const outPath = path.join(root, 'NLG_STUDIO_SNAPSHOT.txt');
fs.writeFileSync(outPath, chunks.join('\n'), 'utf8');
const stats = fs.statSync(outPath);
console.log(`Wrote ${outPath} (${(stats.size / 1024).toFixed(1)} KB)`);
