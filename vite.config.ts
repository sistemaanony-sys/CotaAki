import { readFileSync } from 'node:fs';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

// Build de produção só passa se o endereço do backend estiver certo:
//  - VITE_API_URL definido (não existe endereço padrão no código);
//  - https;
//  - o mesmo backend liberado na CSP do vercel.json e do netlify.toml
//    (senão o navegador bloqueia as chamadas e o site fica "sem internet").
// Build apontando para localhost (teste no próprio computador) só mostra um aviso.
const checkBackendUrl = (apiUrl: string | undefined, captchaKey: string | undefined, allowNoCaptcha: boolean) => {
  const fix = 'Rode: node scripts/set-backend-url.mjs https://<seu-backend> e defina VITE_API_URL=https://<seu-backend>/api';
  if (!apiUrl) {
    throw new Error(`VITE_API_URL não definido: o site não saberia onde está o backend.\n${fix}`);
  }
  let url: URL;
  try {
    url = new URL(apiUrl);
  } catch {
    throw new Error(`VITE_API_URL inválido: "${apiUrl}".\n${fix}`);
  }
  if (['localhost', '127.0.0.1'].includes(url.hostname)) {
    console.warn(`\n⚠️  Build apontando para ${url.origin} (só serve para teste local)\n`);
    return;
  }
  if (url.protocol !== 'https:') {
    throw new Error(`VITE_API_URL precisa usar https:// (recebido: ${apiUrl}).`);
  }
  // Sem a chave pública o CAPTCHA não aparece e ninguém consegue se cadastrar
  // (o backend em produção exige o CAPTCHA). VITE_ALLOW_NO_CAPTCHA=true desliga.
  if (!captchaKey && !allowNoCaptcha) {
    throw new Error('VITE_TURNSTILE_SITE_KEY não definido: o CAPTCHA do cadastro não apareceria (DEPLOY.md, passo 3.5).');
  }
  for (const file of ['vercel.json', 'netlify.toml']) {
    const csp = readFileSync(file, 'utf8');
    if (!csp.includes(`connect-src 'self' ${url.origin}`)) {
      throw new Error(`${file}: a CSP não libera ${url.origin}.\n${fix}`);
    }
    // Sem isto a Vercel recusa reduzir as fotos e o servidor volta a mandar as originais
    if (file === 'vercel.json' && !csp.includes(`"hostname": "${url.hostname}"`)) {
      throw new Error(`vercel.json: "images" não libera ${url.hostname}.\n${fix}`);
    }
  }
};

// O Vite já gera arquivos com hash no nome, então não é preciso nenhum "cache break" manual.
export default defineConfig(({ command, mode }) => {
  if (command === 'build') {
    const env = loadEnv(mode, process.cwd(), 'VITE_');
    checkBackendUrl(env.VITE_API_URL, env.VITE_TURNSTILE_SITE_KEY, env.VITE_ALLOW_NO_CAPTCHA === 'true');
  }

  return {
    plugins: [react()],
    server: {
      // Só este computador acessa o servidor de desenvolvimento. Antes ele ficava
      // aberto para toda a rede (Wi-Fi), expondo arquivos do projeto.
      // Para testar no celular: DEV_HOST=0.0.0.0 npm run dev
      host: process.env.DEV_HOST || 'localhost',
      port: 3000,
      strictPort: true,
      fs: { strict: true, deny: ['.env', '.env.*', '*.{crt,pem,key}', '**/backend/**'] },
    },
    build: {
      outDir: 'dist',
      sourcemap: false,
    },
  };
});
