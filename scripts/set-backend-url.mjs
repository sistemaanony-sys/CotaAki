// Libera o endereço do backend na CSP do site (img-src e connect-src):
//   - vercel.json (e em "images": só as fotos desse backend são reduzidas pela Vercel)
//   - netlify.toml
// O site em si lê o endereço da variável VITE_API_URL (painel da Netlify/Vercel);
// não existe endereço fixo no código. O build falha se os dois não baterem.
// Uso: node scripts/set-backend-url.mjs https://rafflehub-api.onrender.com
import { readFileSync, writeFileSync } from 'node:fs';

const arg = process.argv[2];
let url;
try {
  url = new URL(arg);
} catch {
  console.error('Uso: node scripts/set-backend-url.mjs https://seu-backend.onrender.com');
  process.exit(1);
}
if (url.protocol !== 'https:') {
  console.error('O backend em produção precisa usar https://');
  process.exit(1);
}
if (url.pathname !== '/' || url.search || url.hash) {
  console.error(`Informe só o endereço do backend, sem caminho (ex.: ${url.origin})`);
  process.exit(1);
}
const origin = url.origin;

const setCsp = (s) => s
  .replace(/(img-src 'self' data: blob: )https:\/\/[^\s;"]+/, `$1${origin}`)
  .replace(/(connect-src 'self' )https:\/\/[^\s;"]+/, `$1${origin}`)
  .replace(/("hostname": ")[^"]+/, `$1${url.hostname}`);

for (const file of ['vercel.json', 'netlify.toml']) {
  const before = readFileSync(file, 'utf8');
  const after = setCsp(before);
  if (!after.includes(`img-src 'self' data: blob: ${origin}`) || !after.includes(`connect-src 'self' ${origin}`)) {
    console.error(`❌ ${file}: não encontrei onde trocar o endereço`);
    process.exit(1);
  }
  writeFileSync(file, after);
  console.log(`${before === after ? '=' : '✔'} ${file}`);
}
console.log(`\nBackend liberado na CSP: ${origin}`);
console.log(`Agora, no painel da Netlify/Vercel, defina VITE_API_URL=${origin}/api e publique o site de novo.`);
console.log(`E no Render, coloque o endereço do site em CORS_ORIGINS.`);
