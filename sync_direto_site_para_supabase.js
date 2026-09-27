const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { createClient } = require('@supabase/supabase-js');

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

  const cotasPorParceiro = {};
  const falhas = [];
  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 1000 },
      locale: 'pt-BR'
    });
    const page = await context.newPage();

    const partners = config.partners || [];

    const tentativasMax = 2;
    for (const p of partners) {
      let cotas = null;
      for (let tentativa = 1; tentativa <= tentativasMax; tentativa++) {
        try {
          cotas = p.type === 'direct_table'
            ? await coletarCotasDirectTable(page, p)
            : await coletarCotasIframeChip(page, p);
          break;
        } catch (err) {
          console.error(`Erro ao coletar de ${p.name} (tentativa ${tentativa}/${tentativasMax}):`, err.message);
          if (tentativa < tentativasMax) await page.waitForTimeout(10000);
        }
      }
      if (cotas === null) {
        falhas.push(p.name);
        continue;
      }
      cotasPorParceiro[p.name] = cotas.map(normalizarCota);
      console.log(`Sucesso em ${p.name}: ${cotas.length} cotas.`);
    }
    return { cotasPorParceiro, falhas };
  } finally {
    await browser.close();
  }
}

async function enviarCotasParaSupabase(config, cotasPorParceiro) {
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceKey) {
    throw new Error('Variável de ambiente SUPABASE_SERVICE_ROLE_KEY não definida.');
  }
  const supabase = createClient(config.supabaseUrl, serviceKey);

  const { data: parceiros, error: parceirosError } = await supabase.from('parceiros').select('id, nome');
  if (parceirosError) throw new Error(`Falha ao buscar parceiros: ${parceirosError.message}`);

  const idPorNome = new Map(parceiros.map(p => [p.nome, p.id]));

  const linhas = [];
  for (const [nomeParceiro, cotas] of Object.entries(cotasPorParceiro)) {
    const parceiroId = idPorNome.get(nomeParceiro);
    if (!parceiroId) {
      throw new Error(`Parceiro "${nomeParceiro}" não encontrado na tabela parceiros do Supabase. Cadastre-o primeiro no admin.`);
    }
    const partnerConfig = config.partners.find(p => p.name === nomeParceiro);
    for (const cota of cotas) {
      const credito = parseFloat(cota.credito.replace(',', '.'));
      const entrada = parseFloat(cota.entrada.replace(',', '.'));
      const prazo = parseInt(cota.prazo, 10);
      const parcela = parseFloat(cota.parcela.replace(',', '.'));
      const vencimentoValido = /^\d{2}\/\d{2}\/\d{4}$/.test(cota.vencimento);

      if (!cota.codigo || Number.isNaN(credito) || Number.isNaN(entrada) || Number.isNaN(prazo) || Number.isNaN(parcela) || !vencimentoValido) {
        throw new Error(`Cota inválida do parceiro "${nomeParceiro}" — dado provavelmente mudou de formato na fonte: ${JSON.stringify(cota)}`);
      }

      linhas.push({
        parceiro_id: parceiroId,
        codigo: cota.codigo,
        administradora: partnerConfig.administradora || 'YAMAHA',
        credito,
        entrada,
        prazo,
        parcela,
        vencimento: cota.vencimento
      });
    }
  }

  const idsParceiros = Object.keys(cotasPorParceiro).map(nome => idPorNome.get(nome));

  // Um upsert em lote não pode ter duas linhas com a mesma chave de conflito
  // (o Postgres rejeita com "ON CONFLICT DO UPDATE command cannot affect row
  // a second time") — o site do parceiro às vezes lista a mesma cota duas
  // vezes na mesma coleta, então deduplicamos por parceiro_id+codigo antes de
  // enviar, mantendo a última ocorrência (dado mais recente da varredura).
  const linhasPorChave = new Map();
  for (const linha of linhas) {
    linhasPorChave.set(`${linha.parceiro_id}:${linha.codigo}`, linha);
  }
  const linhasUnicas = [...linhasPorChave.values()];
  if (linhasUnicas.length < linhas.length) {
    console.log(`Aviso: ${linhas.length - linhasUnicas.length} cota(s) duplicada(s) na coleta foram descartadas antes do upsert.`);
  }

  console.log(`Sincronizando ${linhasUnicas.length} cartas de parceiros no Supabase (upsert por parceiro_id+codigo)...`);

  const { error: upsertError } = await supabase
    .from('cartas_parceiros')
    .upsert(linhasUnicas, { onConflict: 'parceiro_id,codigo' });
  if (upsertError) throw new Error(`Falha ao gravar cartas: ${upsertError.message}`);

  const codigosVigentes = new Set(linhas.map(l => `${l.parceiro_id}:${l.codigo}`));
  const { data: existentes, error: existentesError } = await supabase
    .from('cartas_parceiros')
    .select('id, parceiro_id, codigo, reservada_por, vendida_em')
    .in('parceiro_id', idsParceiros);
  if (existentesError) throw new Error(`Falha ao buscar cartas existentes: ${existentesError.message}`);

  const idsParaRemover = existentes
    .filter((row) => !codigosVigentes.has(`${row.parceiro_id}:${row.codigo}`))
    .filter((row) => !row.reservada_por && !row.vendida_em)
    .map((row) => row.id);

  if (idsParaRemover.length > 0) {
    const { error: deleteError } = await supabase.from('cartas_parceiros').delete().in('id', idsParaRemover);
    if (deleteError) throw new Error(`Falha ao remover cartas obsoletas: ${deleteError.message}`);
  }

  console.log(`Supabase confirmou: ${linhas.length} cartas atualizadas, ${idsParaRemover.length} removidas.`);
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

  const { cotasPorParceiro, falhas } = await coletarDeTodos(config);

  if (falhas.length > 0) {
    throw new Error(
      `Coleta falhou para: ${falhas.join(', ')}. Nada foi enviado ao Supabase, pois a sincronização ` +
      `substitui todas as cartas dos parceiros a cada envio — enviar só os parceiros que tiveram ` +
      `sucesso apagaria as cotas dos parceiros que falharam.`
    );
  }

  const totalCotas = Object.values(cotasPorParceiro).reduce((sum, c) => sum + c.length, 0);
  console.log(`Total geral de cartas: ${totalCotas}`);

  if (totalCotas === 0) {
    console.log('Nenhuma cota encontrada em nenhum parceiro.');
    return;
  }

  if (dryRun) {
    fs.writeFileSync('dry-run-output.json', JSON.stringify(cotasPorParceiro, null, 2));
    console.log(`Dry-run: ${totalCotas} cotas salvas em dry-run-output.json (nada foi enviado ao Supabase).`);
    return;
  }

  await enviarCotasParaSupabase(config, cotasPorParceiro);
  console.log('Sincronização global concluída.');
}

main().catch(err => {
  console.error('ERRO:', err);
  process.exit(1);
});
