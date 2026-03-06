const mysql = require("mysql2/promise");
const { google } = require("googleapis");
const cron = require("node-cron");

// ─── CONFIGURAÇÕES ───────────────────────────────────────────────
const DB_CONFIG = {
  host: process.env.MYSQLHOST,
  port: process.env.MYSQLPORT || 3306,
  user: process.env.MYSQLUSER,
  password: process.env.MYSQLPASSWORD,
  database: process.env.MYSQLDATABASE,
};
const SPREADSHEET_ID = process.env.SPREADSHEET_ID;
// ─────────────────────────────────────────────────────────────────

// Autenticação Google via Service Account
function getGoogleAuth() {
  const credentials = JSON.parse(process.env.GOOGLE_CREDENTIALS);
  return new google.auth.GoogleAuth({
    credentials,
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
}

// Conecta ao banco e busca os dados
async function fetchData() {
  const conn = await mysql.createConnection(DB_CONFIG);

  // Acessos com tempo de permanência calculado
  const [access] = await conn.execute(`
    SELECT
      id,
      code,
      entry_time,
      exit_time,
      CASE
        WHEN exit_time IS NOT NULL
        THEN TIMESTAMPDIFF(MINUTE, entry_time, exit_time)
        ELSE TIMESTAMPDIFF(MINUTE, entry_time, NOW())
      END AS duration_minutes,
      CASE WHEN exit_time IS NULL THEN 'No pátio' ELSE 'Saiu' END AS status
    FROM access
    ORDER BY entry_time DESC
    LIMIT 1000
  `);

  // Pagamentos
  const [payments] = await conn.execute(`
    SELECT
      p.access_id,
      p.amount,
      p.payment_status,
      p.paid,
      p.external_id,
      a.entry_time,
      a.exit_time
    FROM payments p
    LEFT JOIN access a ON a.id = p.access_id
    ORDER BY p.access_id DESC
    LIMIT 1000
  `);

  // Resumo geral
  const [summary] = await conn.execute(`
    SELECT
      COUNT(*) AS total_acessos,
      SUM(CASE WHEN exit_time IS NULL THEN 1 ELSE 0 END) AS veiculos_no_patio,
      SUM(CASE WHEN exit_time IS NOT NULL THEN 1 ELSE 0 END) AS total_saidas,
      ROUND(AVG(TIMESTAMPDIFF(MINUTE, entry_time, IFNULL(exit_time, NOW()))), 1) AS tempo_medio_min
    FROM access
  `);

  const [paymentSummary] = await conn.execute(`
    SELECT
      COUNT(*) AS total_pagamentos,
      SUM(CASE WHEN payment_status = 'approved' THEN amount ELSE 0 END) AS receita_total,
      SUM(CASE WHEN payment_status = 'pending' THEN 1 ELSE 0 END) AS pagamentos_pendentes
    FROM payments
  `);

  await conn.end();
  return { access, payments, summary: summary[0], paymentSummary: paymentSummary[0] };
}

// Atualiza as abas da planilha
async function updateSheets(data) {
  const auth = getGoogleAuth();
  const sheets = google.sheets({ version: "v4", auth });

  const now = new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });

  // ── Aba: Resumo ──
  const summaryValues = [
    ["📊 RESUMO DO ESTACIONAMENTO", ""],
    ["Última atualização", now],
    ["", ""],
    ["MÉTRICA", "VALOR"],
    ["Total de acessos", data.summary.total_acessos],
    ["Veículos no pátio agora", data.summary.veiculos_no_patio],
    ["Total de saídas", data.summary.total_saidas],
    ["Tempo médio de permanência (min)", data.summary.tempo_medio_min],
    ["", ""],
    ["PAGAMENTOS", ""],
    ["Total de pagamentos", data.paymentSummary.total_pagamentos],
    ["Receita total (R$)", Number(data.paymentSummary.receita_total || 0).toFixed(2)],
    ["Pagamentos pendentes", data.paymentSummary.pagamentos_pendentes],
  ];

  // ── Aba: Acessos ──
  const accessHeader = ["ID", "Código", "Entrada", "Saída", "Duração (min)", "Status"];
  const accessRows = data.access.map((r) => [
    r.id,
    r.code,
    r.entry_time ? new Date(r.entry_time).toLocaleString("pt-BR") : "",
    r.exit_time ? new Date(r.exit_time).toLocaleString("pt-BR") : "",
    r.duration_minutes,
    r.status,
  ]);

  // ── Aba: Pagamentos ──
  const paymentsHeader = ["Access ID", "Valor (R$)", "Status", "Pago", "Entrada", "Saída"];
  const paymentsRows = data.payments.map((r) => [
    r.access_id,
    Number(r.amount || 0).toFixed(2),
    r.payment_status,
    r.paid === 1 || r.paid?.toString() === "0x01" ? "Sim" : "Não",
    r.entry_time ? new Date(r.entry_time).toLocaleString("pt-BR") : "",
    r.exit_time ? new Date(r.exit_time).toLocaleString("pt-BR") : "",
  ]);

  // Envia para o Google Sheets
  const requests = [
    {
      range: "Resumo!A1",
      values: summaryValues,
    },
    {
      range: "Acessos!A1",
      values: [accessHeader, ...accessRows],
    },
    {
      range: "Pagamentos!A1",
      values: [paymentsHeader, ...paymentsRows],
    },
  ];

  for (const req of requests) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: SPREADSHEET_ID,
      range: req.range,
      valueInputOption: "USER_ENTERED",
      requestBody: { values: req.values },
    });
  }

  console.log(`✅ Planilha atualizada em ${now}`);
}

// Função principal
async function sync() {
  try {
    console.log("🔄 Sincronizando dados...");
    const data = await fetchData();
    await updateSheets(data);
  } catch (err) {
    console.error("❌ Erro na sincronização:", err.message);
    console.error("🔍 Detalhes:", JSON.stringify(err, null, 2));
    console.error("📍 Stack:", err.stack);
  }
}

// Roda imediatamente ao iniciar
sync();

// Agenda para rodar a cada 15 minutos
cron.schedule("*/15 * * * *", () => {
  console.log("⏰ Executando sincronização agendada...");
  sync();
});

console.log("🚀 Serviço iniciado — sincronizando a cada 15 minutos");
