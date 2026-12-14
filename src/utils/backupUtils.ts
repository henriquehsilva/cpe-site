function escape(v: unknown): string {
  const s = v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  return s.includes(',') || s.includes('"') || s.includes('\n')
    ? `"${s.replace(/"/g, '""')}"`
    : s;
}

function toCsv(rows: Record<string, unknown>[]): string {
  if (!rows || rows.length === 0) return '(sem dados)\n';
  const keys = Object.keys(rows[0]).filter(k => k !== 'id');
  return [
    keys.join(','),
    ...rows.map(r => keys.map(k => escape(r[k])).join(',')),
  ].join('\n') + '\n';
}

function readRows(key: string): Record<string, unknown>[] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

const MODULES = [
  { label: 'EFETIVO',                             key: 'cpe-site:efetivo:v1' },
  { label: 'ANIVERSARIANTES',                     key: 'cpe-site:aniversariantes:v1' },
  { label: 'PLANO DE CHAMADA',                    key: 'cpe-site:plano-chamada:v1' },
  { label: 'AGENDA',                              key: 'cpe-site:agenda:v1' },
  { label: 'AGENDA DE AUDIÊNCIAS',                key: 'cpe-site:agenda-audiencias:v1' },
  { label: 'DISPENSA RECOMPENSA — CMDO 2026',     key: 'cpe-site:dispensa-recompensa:cmdo:v1' },
  { label: 'DISPENSA RECOMPENSA — OUTRAS 2026',   key: 'cpe-site:dispensa-recompensa:outras:v1' },
  { label: 'DISPENSA RECOMPENSA — ANUAL 2026',    key: 'cpe-site:dispensa-recompensa:anual:v1' },
  { label: 'DISPENSA RECOMPENSA — CMDO 2027',     key: 'cpe-site:dispensa-recompensa:cmdo-2027:v1' },
  { label: 'DISPENSA RECOMPENSA — OUTRAS 2027',   key: 'cpe-site:dispensa-recompensa:outras-2027:v1' },
  { label: 'DISPENSA RECOMPENSA — ANUAL 2027',    key: 'cpe-site:dispensa-recompensa:anual-2027:v1' },
  { label: 'MAPA DO EFETIVO',                     key: 'cpe-site:mapa-efetivo:v1' },
  { label: 'ARMAMENTO',                           key: 'cpe-site:armamento:v1' },
  { label: 'VIATURAS',                            key: 'cpe-site:viaturas:v1' },
  { label: 'CARÁTER GERAL — DIÁRIO',              key: 'cpe-site:carater-geral:v2' },
  { label: 'CARÁTER GERAL — HIST. VEÍCULOS',     key: 'cpe-site:carater-historico-veiculos:v1' },
  { label: 'CARÁTER GERAL — ALERTAS HISTÓRICOS', key: 'cpe-site:carater-alertas-historico:v1' },
  { label: 'QTS 50º CPT',                        key: 'cpe-site:qts-50-cpt:v2' },
];

export function downloadBackup() {
  const sep = '='.repeat(60);
  const ts = new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  const parts: string[] = [`BACKUP CPE ANÁPOLIS — ${ts}\n\n`];

  for (const mod of MODULES) {
    const rows = readRows(mod.key);
    parts.push(`${sep}\n${mod.label}\n${sep}\n`);
    parts.push(toCsv(rows));
    parts.push('\n');
  }

  const blob = new Blob([parts.join('')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `backup-cpe-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
