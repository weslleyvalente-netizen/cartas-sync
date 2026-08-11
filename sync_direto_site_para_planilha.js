const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const os = require('os');
const { chromium } = require('playwright');

const CONFIG_PATH = process.env.CONFIG_PATH || path.join(__dirname, 'config.json');
const CHROMIUM_PATH = process.env.CHROMIUM_PATH || undefined;

function carregarConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error(`Arquivo de configuração não encontrado: ${CONFIG_PATH}.`);
  }
  return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
}

function valor(v) {
  return v === null || v === undefined ? '' : String(v).trim();
}

/**
 * Mantém a vírgula como separador decimal (centavos) e remove
 * apenas os pontos de milhar, replicando a formatação brasileira.
 */
function valorSemMoeda(v) {
  return valor(v).replace(/R\$\s*/gi, '').replace(/\./g, '').trim();
}

function normalizarCota(cota) {
  return {
    codigo: valor(cota.codigo),
    credito: valorSemMoeda(cota.credito),
    prazo: valor(cota.prazo),
    parcela: valorSemMoeda(cota.parcela),
    vencimento: valor(cota.vencimento),
    entrada: valorSemMoeda(cota.entrada ?? cota.custo)
  };
}

async function coletarCotasIframeChip(page, partner) {
  console.log(`Coletando via Iframe/Chip: ${partner.name}`);
  let tentativas = 0;
  while (tentativas < 3) {
    try {
      await page.goto(partner.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      break;
    } catch (e) {
      tentativas++;
      if (tentativas >= 3) throw e;
      console.log(`Falha na conexão (${e.message}). Tentando novamente (${tentativas}/3)...`);
      await page.waitForTimeout(10000);
    }
  }
  await page.waitForTimeout(8000);

  const frame = page.frames().find(f => f.name() === 'userHtmlFrame') || page.frames().find(f => f.url().endsWith('/blank'));
  if (!frame) {
    throw new Error(`Não encontrei o frame interno para ${partner.name}`);
  }

  await frame.evaluate(() => {
    if (typeof selecionarChip === 'function') selecionarChip('padrao');
    else if (typeof trocarAba === 'function') trocarAba('cotas');
  });

  await frame.waitForFunction(() => {
    const b = document.body;
    if (!b) return false;
    const t = b.innerText || "";
    const hasHeader = t.includes("CÓDIGO") || t.includes("Código") || t.includes("CREDITO");
    const hasRows = document.querySelectorAll("table tr").length > 1;
    return hasHeader && hasRows;
  }, null, { timeout: 90000 });

  return await frame.evaluate(() => {
    const table = document.querySelector('table');
    if (!table) return [];
    const headers = [...table.querySelectorAll('thead th')].map(th => th.innerText.trim().toLowerCase());
    const indice = n => headers.findIndex(h => h.includes(n));
    const idx = {
      cod: indice('código'), cre: indice('crédito'), ent: indice('entrada'),
      prz: indice('prazo'), par: indice('parcela'), ven: indice('vencimento')
    };
    return [...table.querySelectorAll('tbody tr')].map(tr => {
      const cells = [...tr.querySelectorAll('td,th')].map(td => td.innerText.trim());
      return {
        codigo: cells[idx.cod], credito: cells[idx.cre], entrada: cells[idx.ent],
        prazo: cells[idx.prz], parcela: cells[idx.par], vencimento: cells[idx.ven]
      };
    }).filter(c => /^\d+$/.test(c.codigo));
  });
}

async function coletarCotasDirectTable(page, partner) {
  console.log(`Coletando via Direct Table: ${partner.name}`);
  await page.goto(partner.url, { waitUntil: 'networkidle', timeout: 60000 });
  await page.waitForSelector('table tbody tr', { timeout: 30000 });

  return await page.evaluate((filterTypes) => {
    const rows = Array.from(document.querySelectorAll('table tbody tr'));
    const headers = Array.from(document.querySelectorAll('table thead th')).map(th => th.innerText.toLowerCase());
    const idx = (name) => headers.findIndex(h => h.includes(name));
    const indices = {
      cod: idx('código'), cre: idx('crédito'), ent: idx('entrada'),
      prz: idx('prazo'), par: idx('parcela'), ven: idx('vencimento'), tip: idx('tipo')
    };

    return rows.map(row => {
      const cells = Array.from(row.querySelectorAll('td')).map(td => td.innerText.trim());
      const tipo = (cells[indices.tip] || '').toLowerCase();

      if (filterTypes && filterTypes.length > 0) {
        const matches = filterTypes.some(f => tipo.includes(f.toLowerCase()));
        if (!matches) return null;
      }

      return {
        codigo: cells[indices.cod], credito: cells[indices.cre], entrada: cells[indices.ent],
        prazo: cells[indices.prz], parcela: cells[indices.par], vencimento: cells[indices.ven]
      };
    }).filter(c => c !== null);
  }, partner.filter);
}

async function coletarDeTodos(config) {
  const browser = await chromium.launch({
    headless: config.headless !== false,
    ...(CHROMIUM_PATH ? { executablePath: CHROMIUM_PATH } : {}),
    args: ['--no-sandbox', '--disable-dev-shm-usage']
  });

  const todasCotas = [];
  const falhas = [];
  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 1000 },
      locale: 'pt-BR'
    });
    const page = await context.newPage();

    const partners = config.partners || [];

    for (const p of partners) {
      try {
        let cotas = [];
        if (p.type === 'direct_table') {
          cotas = await coletarCotasDirectTable(page, p);
        } else {
          cotas = await coletarCotasIframeChip(page, p);
        }
        todasCotas.push(...cotas);
        console.log(`Sucesso em ${p.name}: ${cotas.length} cotas.`);
      } catch (err) {
        console.error(`Erro ao coletar de ${p.name}:`, err.message);
        falhas.push(p.name);
      }
    }
    return { cotas: todasCotas.map(normalizarCota), falhas };
  } finally {
    await browser.close();
  }
}

async function enviarCotasParaWebApp(config, cotas) {
  const endpoint = config.webAppUrl;
  const secret = process.env.CARTAS_SYNC_SECRET;
  if (!secret) {
    throw new Error('Variável de ambiente CARTAS_SYNC_SECRET não definida.');
  }
  const payload = { secret, cotas };

  console.log(`Enviando ${cotas.length} cartas ao Web App...`);

  const tmpPath = path.join(os.tmpdir(), `payload_${Date.now()}.json`);
  fs.writeFileSync(tmpPath, JSON.stringify(payload));

  try {
    const res = execFileSync('curl', [
      '-L', '-sS', '-H', 'Content-Type: application/json',
      '--data-binary', `@${tmpPath}`, endpoint
    ], { encoding: 'utf8' });
    const dados = JSON.parse(res);
    if (!dados.ok) throw new Error(res);
    console.log(`Web App confirmou: ${dados.total || cotas.length} cartas gravadas.`);
  } finally {
    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
  }
}

/**
 * Checagem de horário comercial independente do fuso do host
 * (necessário porque o runner do GitHub Actions roda em UTC).
 */
function horaPermitidaAgora() {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Sao_Paulo',
    hour: 'numeric',
    hour12: false,
    weekday: 'short'
  });
  const parts = fmt.formatToParts(new Date());
  const hora = Number(parts.find(p => p.type === 'hour').value);
  const diaTexto = parts.find(p => p.type === 'weekday').value;
  const dias = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 0 };
  const dia = dias[diaTexto];

  if (dia >= 1 && dia <= 5 && hora >= 8 && hora <= 19) return true;
  if (dia === 6 && hora >= 8 && hora <= 12) return true;
  return false;
}

async function main() {
  const config = carregarConfig();
  const dryRun = process.argv.includes('--dry-run');

  if (!horaPermitidaAgora() && !process.argv.includes('--force')) {
    console.log('Fora do horário comercial (America/Sao_Paulo). Abortando.');
    return;
  }

  const { cotas, falhas } = await coletarDeTodos(config);

  if (falhas.length > 0) {
    throw new Error(
      `Coleta falhou para: ${falhas.join(', ')}. Nada foi enviado ao Web App, pois ele ` +
      `substitui a planilha inteira a cada envio — enviar só os parceiros que tiveram ` +
      `sucesso apagaria as cotas dos parceiros que falharam.`
    );
  }

  console.log(`Total geral de cartas: ${cotas.length}`);

  if (cotas.length === 0) {
    console.log('Nenhuma cota encontrada em nenhum parceiro.');
    return;
  }

  if (dryRun) {
    fs.writeFileSync('dry-run-output.json', JSON.stringify(cotas, null, 2));
    console.log(`Dry-run: ${cotas.length} cotas salvas em dry-run-output.json (nada foi enviado ao Web App).`);
    return;
  }

  await enviarCotasParaWebApp(config, cotas);
  console.log('Sincronização global concluída.');
}

main().catch(err => {
  console.error('ERRO:', err);
  process.exit(1);
});
