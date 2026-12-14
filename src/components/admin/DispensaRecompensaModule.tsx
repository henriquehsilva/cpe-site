import { useState, useMemo, useEffect } from 'react';
import * as XLSX from 'xlsx';
import {
  ArrowLeft, Plus, Eye, Pencil, Trash2, X, Save,
  Search, Download, FileSpreadsheet, Printer, AlertCircle,
} from 'lucide-react';
import {
  dispensaCmdoDB, outrasDispensasDB, dispensaAnualDB,
  dispensaCmdo2027DB, outrasDispensas2027DB, dispensaAnual2027DB,
  DispensaCmdo, DispensaOutra, DispensaAnual,
} from '../../data/dispensaRecompensa';
import { ModulePermission } from '../../types/rbac';
import { usePersistentState } from '../../hooks/usePersistentState';

// ── helpers ───────────────────────────────────────────────────────────────────

function nextId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

// Reatribui ord = 1..N pela ordem atual (estável), eliminando duplicatas e furos.
function normalizeOrd<T extends { ord: number }>(list: T[]): T[] {
  return list
    .map((item, i) => ({ item, i }))
    .sort((a, b) => a.item.ord - b.item.ord || a.i - b.i)
    .map(({ item }, idx) => ({ ...item, ord: idx + 1 }));
}

// Move o item `id` para a posição indicada pelo seu próprio `ord`, empurrando os
// demais (que mantêm a ordem relativa entre si) e renumerando 1..N em seguida.
function reorderToOrd<T extends { id: string; ord: number }>(list: T[], id: string): T[] {
  const target = list.find(item => item.id === id);
  if (!target) return normalizeOrd(list);
  const rest = list.filter(item => item.id !== id).sort((a, b) => a.ord - b.ord);
  const idx = Math.max(0, Math.min(rest.length, target.ord - 1));
  const merged = [...rest.slice(0, idx), target, ...rest.slice(idx)];
  return merged.map((item, i) => ({ ...item, ord: i + 1 }));
}

function emptyDisp() {
  return Array.from({ length: 5 }, () => ({ data: '', dopm: '' }));
}

function emptyOutrasDisp() {
  return Array.from({ length: 5 }, () => ({ data: '', dopm: '' }));
}

function hasCmdo(r: DispensaCmdo)  { return !!(r.periodo || r.dopm || r.sei); }
function getOutrasDispensas(r: DispensaOutra) {
  const legacy = r as DispensaOutra & Partial<DispensaCmdo> & {
    dispensas?: { data?: string; periodo?: string; dopm?: string }[];
  };
  if (Array.isArray(legacy.dispensas)) {
    const convertidas = legacy.dispensas.map(d => ({ data: d.data || d.periodo || '', dopm: d.dopm || '' }));
    return [...convertidas, ...emptyOutrasDisp()].slice(0, 5);
  }
  return [
    { data: legacy.periodo || '', dopm: legacy.dopm || '' },
    ...emptyOutrasDisp().slice(1),
  ];
}

function hasOutras(r: DispensaOutra) { return getOutrasDispensas(r).some(d => d.data || d.dopm); }
function hasAnual(r: DispensaAnual) { return r.dispensas.some(d => d.data || d.dopm); }

function pessoaKey(r: { rg: string; nome: string }) {
  return r.rg.trim() || r.nome.trim().toLocaleLowerCase('pt-BR');
}

// Calcula dias de datas isoladas, intervalos (inclusive "09 a 13/01") ou textos como "8 dias".
function quantidadeNoPeriodo(periodo: string, ano: number) {
  const quantidadeInformada = periodo.match(/\b(\d{1,3})\s*dias?\b/i);
  if (quantidadeInformada) return Number(quantidadeInformada[1]);
  const intervalo = periodo.match(/\b(\d{1,2})(?:\/(\d{1,2}))?\s*(?:a|à|-)\s*(\d{1,2})\/(\d{1,2})\b/i);
  if (!intervalo) return /\b\d{1,2}\/\d{1,2}\b/.test(periodo) ? 1 : 0;
  const [, diaInicio, mesInicioInformado, diaFim, mesFim] = intervalo;
  const mesInicio = mesInicioInformado || mesFim;
  const inicio = new Date(ano, Number(mesInicio) - 1, Number(diaInicio)).getTime();
  const fim = new Date(ano, Number(mesFim) - 1, Number(diaFim)).getTime();
  const dias = Math.round(Math.abs(fim - inicio) / 86_400_000) + 1;
  return Math.max(dias, 1);
}

function quantidadeCmdo(r: DispensaCmdo) {
  return hasCmdo(r) ? 5 : 0;
}

function quantidadeOutras(r: DispensaOutra, ano: number) {
  return getOutrasDispensas(r).reduce((total, d) => total +
    (d.data ? quantidadeNoPeriodo(d.data, ano) : (d.dopm ? 1 : 0)), 0);
}

function quantidadeAnual(r: DispensaAnual, ano: number) {
  return r.dispensas.reduce((total, d) => total +
    (d.data ? quantidadeNoPeriodo(d.data, ano) : (d.dopm ? 1 : 0)), 0);
}

function calcularTotais(cmdo: DispensaCmdo[], outras: DispensaOutra[], anual: DispensaAnual[], ano: number) {
  const totais = new Map<string, number>();
  const add = (r: { rg: string; nome: string }, quantidade: number) => {
    const key = pessoaKey(r);
    totais.set(key, (totais.get(key) || 0) + quantidade);
  };
  cmdo.forEach(r => add(r, quantidadeCmdo(r)));
  outras.forEach(r => add(r, quantidadeOutras(r, ano)));
  anual.forEach(r => add(r, quantidadeAnual(r, ano)));
  return totais;
}

// ── XLSX export ───────────────────────────────────────────────────────────────

const HDR_ROWS = [
  ['ESTADO DE GOIÁS'],
  ['SECRETARIA DE ESTADO DA SEGURANÇA PÚBLICA'],
  ['POLÍCIA MILITAR DO ESTADO DE GOIÁS'],
  ['3º COMANDO REGIONAL / 31ª CIPM-CPE - SEI nº 11849'],
  ['SEÇÃO ADMINISTRATIVA P/1'],
  [],
];

interface DadosAno {
  ano: number;
  cmdo: DispensaCmdo[];
  outras: DispensaOutra[];
  anual: DispensaAnual[];
}

function exportXLSX(anos: DadosAno[]) {
  const wb = XLSX.utils.book_new();

  anos.forEach(({ ano, cmdo, outras, anual }) => {
    const totais = calcularTotais(cmdo, outras, anual, ano);
    const total = (r: { rg: string; nome: string }) => totais.get(pessoaKey(r)) || 0;

    const wsCmdo = XLSX.utils.aoa_to_sheet([
      ...HDR_ROWS,
      [`Dispensa Recompensa CMDO GERAL — ${ano}`],
      [],
      ['Ord', 'Posto/Grad.', 'RG', 'Nome', 'Período', 'DOPM', 'Nº SEI DO ITEM', 'TOTAL ANUAL (LIMITE 15)'],
      ...cmdo.map(r => [r.ord, r.posto, r.rg, r.nome, r.periodo, r.dopm, r.sei, total(r)]),
    ]);
    wsCmdo['!cols'] = [
      { wch: 5 }, { wch: 12 }, { wch: 8 }, { wch: 36 },
      { wch: 16 }, { wch: 10 }, { wch: 20 }, { wch: 22 },
    ];
    XLSX.utils.book_append_sheet(wb, wsCmdo, `CMDO ${ano}`);

    const wsOutras = XLSX.utils.aoa_to_sheet([
      ...HDR_ROWS,
      [`Outras Dispensas — ${ano}`],
      [],
      ['Ord', 'Posto/Grad.', 'RG', 'Nome',
        'DATA', 'DOPM', 'DATA', 'DOPM', 'DATA', 'DOPM', 'DATA', 'DOPM', 'DATA', 'DOPM',
        'TOTAL ANUAL (LIMITE 15)'],
      ...outras.map(r => [r.ord, r.posto, r.rg, r.nome,
        ...getOutrasDispensas(r).flatMap(d => [d.data, d.dopm]), total(r)]),
    ]);
    wsOutras['!cols'] = [
      { wch: 5 }, { wch: 12 }, { wch: 8 }, { wch: 36 },
      ...Array.from({ length: 5 }, () => [{ wch: 12 }, { wch: 10 }]).flat(), { wch: 22 },
    ];
    XLSX.utils.book_append_sheet(wb, wsOutras, `OUTRAS ${ano}`);

    const wsAnual = XLSX.utils.aoa_to_sheet([
      ...HDR_ROWS,
      [`Dispensa Recompensa Ano ${ano}`],
      [],
      [
        'Ord', 'Posto/Grad.', 'RG', 'Nome',
        'DATA', 'DOPM', 'DATA', 'DOPM', 'DATA', 'DOPM', 'DATA', 'DOPM', 'DATA', 'DOPM',
        'TOTAL ANUAL (LIMITE 15)',
      ],
      ...anual.map(r => [
        r.ord, r.posto, r.rg, r.nome,
        ...r.dispensas.flatMap(d => [d.data, d.dopm]), total(r),
      ]),
    ]);
    wsAnual['!cols'] = [
      { wch: 5 }, { wch: 12 }, { wch: 8 }, { wch: 36 },
      { wch: 8 }, { wch: 10 }, { wch: 8 }, { wch: 10 },
      { wch: 8 }, { wch: 10 }, { wch: 8 }, { wch: 10 },
      { wch: 8 }, { wch: 10 }, { wch: 22 },
    ];
    XLSX.utils.book_append_sheet(wb, wsAnual, `ANUAL ${ano}`);
  });

  XLSX.writeFile(wb, 'dispensa_recompensa.xlsx');
}

function exportPrint(anos: DadosAno[]) {
  const secoes = anos.map(({ ano, cmdo, outras, anual }) => {
    const totais = calcularTotais(cmdo, outras, anual, ano);
    const total = (r: { rg: string; nome: string }) => totais.get(pessoaKey(r)) || 0;
    const cmdoRows = cmdo.map(r => `
      <tr><td>${r.ord}</td><td>${r.posto}</td><td>${r.rg}</td><td>${r.nome}</td>
      <td>${r.periodo}</td><td>${r.dopm}</td><td>${r.sei}</td><td>${total(r)}/15</td></tr>`).join('');
    const outrasRows = outras.map(r => `
      <tr><td>${r.ord}</td><td>${r.posto}</td><td>${r.rg}</td><td>${r.nome}</td>
      ${getOutrasDispensas(r).map(d => `<td>${d.data}</td><td>${d.dopm}</td>`).join('')}<td>${total(r)}/15</td></tr>`).join('');
    const anualRows = anual.map(r => `
      <tr><td>${r.ord}</td><td>${r.posto}</td><td>${r.rg}</td><td>${r.nome}</td>
      ${r.dispensas.map(d => `<td>${d.data}</td><td>${d.dopm}</td>`).join('')}<td>${total(r)}/15</td></tr>`).join('');

    return `
      <h2>DISPENSA RECOMPENSA — ${ano}</h2>
      <h3>CMDO GERAL</h3>
      <table><thead><tr><th>Ord</th><th>Posto/Grad.</th><th>RG</th><th>Nome</th>
        <th>Período</th><th>DOPM</th><th>Nº SEI</th><th>Total anual</th></tr></thead>
        <tbody>${cmdoRows}</tbody></table>
      <h3>OUTRAS DISPENSAS</h3>
      <table><thead><tr><th>Ord</th><th>Posto/Grad.</th><th>RG</th><th>Nome</th>
        ${Array.from({ length: 5 }, () => '<th>Data</th><th>DOPM</th>').join('')}<th>Total anual</th></tr></thead>
        <tbody>${outrasRows}</tbody></table>
      <h3>ANUAL</h3>
      <table><thead><tr><th>Ord</th><th>Posto/Grad.</th><th>RG</th><th>Nome</th>
        ${Array.from({ length: 5 }, () => '<th>Data</th><th>DOPM</th>').join('')}<th>Total anual</th></tr></thead>
        <tbody>${anualRows}</tbody></table>`;
  }).join('');

  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8">
    <title>Dispensa Recompensa</title>
    <style>
      body{font-family:Arial;font-size:9px;margin:12px}
      h2{font-size:11px;margin:16px 0 6px;page-break-before:always}
      h2:first-of-type{page-break-before:auto}
      h3{font-size:10px;margin:12px 0 4px}
      table{border-collapse:collapse;width:100%;margin-bottom:16px}
      th,td{border:1px solid #bbb;padding:2px 5px}
      th{background:#2d2d2d;color:#fff;text-transform:uppercase;font-size:8px}
    </style></head><body>${secoes}</body></html>`;

  const w = window.open('', '_blank');
  if (w) { w.document.write(html); w.document.close(); w.print(); }
}

// ── types ─────────────────────────────────────────────────────────────────────

type Ano = 2026 | 2027;
type Tab = 'cmdo' | 'outras' | 'anual';
type ModalMode = 'view' | 'edit' | 'create';

interface CmdoForm {
  ord: number; posto: string; rg: string; nome: string;
  periodo: string; dopm: string; sei: string;
}

interface AnualForm {
  ord: number; posto: string; rg: string; nome: string;
  dispensas: { data: string; dopm: string }[];
}

interface OutrasForm {
  ord: number; posto: string; rg: string; nome: string;
  dispensas: { data: string; dopm: string }[];
}

interface GeralForm {
  ano: Ano;
  ord: number;
  posto: string;
  rg: string;
  nome: string;
}

interface Props {
  onBack: () => void;
  permissions?: ModulePermission;
}

// ── component ─────────────────────────────────────────────────────────────────

export default function DispensaRecompensaModule({ onBack, permissions }: Props) {
  const canCreate = !permissions || permissions.create;
  const canEdit   = !permissions || permissions.edit;
  const canDelete = !permissions || permissions.delete;

  const [cmdoData, setCmdoData]   = usePersistentState<DispensaCmdo[]>('cpe-site:dispensa-recompensa:cmdo:v1', dispensaCmdoDB);
  const [outrasData, setOutrasData] = usePersistentState<DispensaOutra[]>('cpe-site:dispensa-recompensa:outras:v1', outrasDispensasDB);
  const [anualData, setAnualData] = usePersistentState<DispensaAnual[]>('cpe-site:dispensa-recompensa:anual:v1', dispensaAnualDB);
  const [cmdo2027Data, setCmdo2027Data] = usePersistentState<DispensaCmdo[]>(
    'cpe-site:dispensa-recompensa:cmdo-2027:v2',
    dispensaCmdo2027DB,
  );
  const [outras2027Data, setOutras2027Data] = usePersistentState<DispensaOutra[]>(
    'cpe-site:dispensa-recompensa:outras-2027:v2',
    outrasDispensas2027DB,
  );
  const [anual2027Data, setAnual2027Data] = usePersistentState<DispensaAnual[]>(
    'cpe-site:dispensa-recompensa:anual-2027:v2',
    dispensaAnual2027DB,
  );

  // Auto-corrige dados já persistidos com Ord duplicado ou fora de sequência.
  useEffect(() => {
    const normalized = normalizeOrd(cmdoData);
    if (JSON.stringify(normalized) !== JSON.stringify(cmdoData)) setCmdoData(normalized);
  }, [cmdoData, setCmdoData]);

  useEffect(() => {
    const normalized = normalizeOrd(cmdo2027Data);
    if (JSON.stringify(normalized) !== JSON.stringify(cmdo2027Data)) setCmdo2027Data(normalized);
  }, [cmdo2027Data, setCmdo2027Data]);

  useEffect(() => {
    const normalized = normalizeOrd(anualData);
    if (JSON.stringify(normalized) !== JSON.stringify(anualData)) setAnualData(normalized);
  }, [anualData, setAnualData]);

  useEffect(() => {
    const normalized = normalizeOrd(anual2027Data);
    if (JSON.stringify(normalized) !== JSON.stringify(anual2027Data)) setAnual2027Data(normalized);
  }, [anual2027Data, setAnual2027Data]);

  useEffect(() => {
      // Converte formatos anteriores para cinco pares de Data/DOPM, como na aba Anual.
    const normalized = normalizeOrd(outrasData.map(item => {
      return { id: item.id, ord: item.ord, posto: item.posto, rg: item.rg, nome: item.nome,
        dispensas: getOutrasDispensas(item) };
    }));
    if (JSON.stringify(normalized) !== JSON.stringify(outrasData)) setOutrasData(normalized);
  }, [outrasData, setOutrasData]);
  useEffect(() => {
    const normalized = normalizeOrd(outras2027Data.map(item => ({
      id: item.id,
      ord: item.ord,
      posto: item.posto,
      rg: item.rg,
      nome: item.nome,
      dispensas: getOutrasDispensas(item),
    })));
    if (JSON.stringify(normalized) !== JSON.stringify(outras2027Data)) setOutras2027Data(normalized);
  }, [outras2027Data, setOutras2027Data]);

  const [ano, setAno] = useState<Ano>(2026);
  const [tab, setTab]             = useState<Tab>('cmdo');
  const [search, setSearch]       = useState('');
  const [soComDispensa, setSoComDispensa] = useState(false);
  const [showExport, setShowExport]       = useState(false);

  // ── cadastro geral nas três abas
  const [geralModal, setGeralModal] = useState(false);
  const [geralForm, setGeralForm] = useState<GeralForm>({ ano: 2026, ord: 1, posto: '', rg: '', nome: '' });
  const [geralErr, setGeralErr] = useState<{ nome?: string }>({});

  // ── CMDO modal state
  const [cmdoModal, setCmdoModal]   = useState<{ mode: ModalMode; item: DispensaCmdo | null } | null>(null);
  const [cmdoForm, setCmdoForm]     = useState<CmdoForm>({ ord: 0, posto: '', rg: '', nome: '', periodo: '', dopm: '', sei: '' });
  const [cmdoErr,  setCmdoErr]      = useState<{ nome?: string }>({});
  const [delCmdo,  setDelCmdo]      = useState<DispensaCmdo | null>(null);

  // ── OUTRAS DISPENSAS modal state
  const [outrasModal, setOutrasModal] = useState<{ mode: ModalMode; item: DispensaOutra | null } | null>(null);
  const [outrasForm, setOutrasForm] = useState<OutrasForm>({ ord: 0, posto: '', rg: '', nome: '', dispensas: emptyOutrasDisp() });
  const [outrasErr, setOutrasErr] = useState<{ nome?: string }>({});
  const [delOutras, setDelOutras] = useState<DispensaOutra | null>(null);

  // ── ANUAL modal state
  const [anualModal, setAnualModal] = useState<{ mode: ModalMode; item: DispensaAnual | null } | null>(null);
  const [anualForm, setAnualForm]   = useState<AnualForm>({ ord: 0, posto: '', rg: '', nome: '', dispensas: emptyDisp() });
  const [anualErr,  setAnualErr]    = useState<{ nome?: string }>({});
  const [delAnual,  setDelAnual]    = useState<DispensaAnual | null>(null);

  const cmdoAtual = ano === 2027 ? cmdo2027Data : cmdoData;
  const setCmdoAtual = ano === 2027 ? setCmdo2027Data : setCmdoData;
  const outrasAtual = ano === 2027 ? outras2027Data : outrasData;
  const setOutrasAtual = ano === 2027 ? setOutras2027Data : setOutrasData;
  const anualAtual = ano === 2027 ? anual2027Data : anualData;
  const setAnualAtual = ano === 2027 ? setAnual2027Data : setAnualData;

  const dadosDoAno = (exercicio: Ano) => exercicio === 2027
    ? { cmdo: cmdo2027Data, outras: outras2027Data, anual: anual2027Data }
    : { cmdo: cmdoData, outras: outrasData, anual: anualData };

  const proximaOrdemGeral = (exercicio: Ano) => {
    const dados = dadosDoAno(exercicio);
    return Math.max(0, ...dados.cmdo.map(r => r.ord), ...dados.outras.map(r => r.ord), ...dados.anual.map(r => r.ord)) + 1;
  };

  const openGeralCreate = () => {
    setGeralForm({ ano, ord: proximaOrdemGeral(ano), posto: '', rg: '', nome: '' });
    setGeralErr({});
    setGeralModal(true);
  };

  const changeGeralAno = (novoAno: Ano) => {
    setGeralForm(form => ({ ...form, ano: novoAno, ord: proximaOrdemGeral(novoAno) }));
  };

  const saveGeral = () => {
    if (!geralForm.nome.trim()) {
      setGeralErr({ nome: 'Nome obrigatório' });
      return;
    }

    const baseId = nextId();
    const dadosComuns = {
      ord: geralForm.ord,
      posto: geralForm.posto.trim(),
      rg: geralForm.rg.trim(),
      nome: geralForm.nome.trim(),
    };
    const cmdoItem: DispensaCmdo = {
      ...dadosComuns,
      id: `cmdo-${baseId}`,
      periodo: '',
      dopm: '',
      sei: '',
    };
    const outrasItem: DispensaOutra = {
      ...dadosComuns,
      id: `outras-${baseId}`,
      dispensas: emptyOutrasDisp(),
    };
    const anualItem: DispensaAnual = {
      ...dadosComuns,
      id: `anual-${baseId}`,
      dispensas: emptyDisp(),
    };

    const setCmdoDestino = geralForm.ano === 2027 ? setCmdo2027Data : setCmdoData;
    const setOutrasDestino = geralForm.ano === 2027 ? setOutras2027Data : setOutrasData;
    const setAnualDestino = geralForm.ano === 2027 ? setAnual2027Data : setAnualData;
    setCmdoDestino(rows => reorderToOrd([...rows, cmdoItem], cmdoItem.id));
    setOutrasDestino(rows => reorderToOrd([...rows, outrasItem], outrasItem.id));
    setAnualDestino(rows => reorderToOrd([...rows, anualItem], anualItem.id));

    setAno(geralForm.ano);
    setSearch('');
    setGeralModal(false);
  };

  // ── filtered rows
  const filteredCmdo = useMemo(() => {
    const q = search.toLowerCase();
    return cmdoAtual.filter(r => {
      if (soComDispensa && !hasCmdo(r)) return false;
      if (!q) return true;
      return (
        r.nome.toLowerCase().includes(q) || r.posto.toLowerCase().includes(q) ||
        r.rg.includes(q) || r.periodo.toLowerCase().includes(q) ||
        r.dopm.toLowerCase().includes(q) || r.sei.includes(q)
      );
    });
  }, [cmdoAtual, search, soComDispensa]);

  const filteredOutras = useMemo(() => {
    const q = search.toLowerCase();
    return outrasAtual.filter(r => {
      if (soComDispensa && !hasOutras(r)) return false;
      if (!q) return true;
      return r.nome.toLowerCase().includes(q) || r.posto.toLowerCase().includes(q) ||
        r.rg.includes(q) || getOutrasDispensas(r).some(d => d.data.toLowerCase().includes(q) ||
          d.dopm.toLowerCase().includes(q));
    });
  }, [outrasAtual, search, soComDispensa]);

  const filteredAnual = useMemo(() => {
    const q = search.toLowerCase();
    return anualAtual.filter(r => {
      if (soComDispensa && !hasAnual(r)) return false;
      if (!q) return true;
      return (
        r.nome.toLowerCase().includes(q) || r.posto.toLowerCase().includes(q) ||
        r.rg.includes(q) ||
        r.dispensas.some(d => d.data.includes(q) || d.dopm.toLowerCase().includes(q))
      );
    });
  }, [anualAtual, search, soComDispensa]);

  // ── shared styles
  const fs  = { background: 'var(--adm-input)', color: 'var(--adm-text)', border: '1px solid var(--adm-border)' };
  const roS = { ...fs, opacity: 0.7 };
  const inputCls = (err?: string) =>
    `adm-input w-full rounded-lg px-3 py-2.5 text-sm border transition-colors ${err ? 'border-red-500/70' : ''}`;

  // ── CMDO GERAL handlers ──────────────────────────────────────────────────

  const openCmdoView = (r: DispensaCmdo) => {
    setCmdoForm(r);
    setCmdoErr({});
    setCmdoModal({ mode: 'view', item: r });
  };

  const openCmdoEdit = (r: DispensaCmdo) => {
    setCmdoForm(r);
    setCmdoErr({});
    setCmdoModal({ mode: 'edit', item: r });
  };

  const saveCmdo = () => {
    if (!cmdoForm.nome.trim()) { setCmdoErr({ nome: 'Nome obrigatório' }); return; }
    if (cmdoModal?.mode === 'create') {
      const id = nextId();
      setCmdoAtual(d => reorderToOrd([...d, { ...cmdoForm, id }], id));
    } else if (cmdoModal?.mode === 'edit' && cmdoModal.item) {
      const id = cmdoModal.item.id;
      setCmdoAtual(d => reorderToOrd(d.map(r => r.id === id ? { ...cmdoForm, id } : r), id));
    }
    setCmdoModal(null);
  };

  const deleteCmdo = () => {
    if (!delCmdo) return;
    setCmdoAtual(d => normalizeOrd(d.filter(r => r.id !== delCmdo.id)));
    setDelCmdo(null);
  };

  // ── OUTRAS DISPENSAS handlers ───────────────────────────────────────────

  const openOutras = (r: DispensaOutra, mode: ModalMode) => {
    setOutrasForm({ ...r, dispensas: getOutrasDispensas(r).map(d => ({ ...d })) });
    setOutrasErr({});
    setOutrasModal({ mode, item: r });
  };

  const saveOutras = () => {
    if (!outrasForm.nome.trim()) { setOutrasErr({ nome: 'Nome obrigatório' }); return; }
    const cleaned = { ...outrasForm, dispensas: outrasForm.dispensas.map(d => ({ ...d })) };
    if (outrasModal?.mode === 'create') {
      const id = nextId();
      setOutrasAtual(d => reorderToOrd([...d, { ...cleaned, id }], id));
    } else if (outrasModal?.mode === 'edit' && outrasModal.item) {
      const id = outrasModal.item.id;
      setOutrasAtual(d => reorderToOrd(d.map(r => r.id === id ? { ...cleaned, id } : r), id));
    }
    setOutrasModal(null);
  };

  const deleteOutras = () => {
    if (!delOutras) return;
    setOutrasAtual(d => normalizeOrd(d.filter(r => r.id !== delOutras.id)));
    setDelOutras(null);
  };

  const changeOutrasDisp = (i: number, field: 'data' | 'dopm', val: string) => {
    setOutrasForm(f => ({ ...f, dispensas: f.dispensas.map((d, idx) => idx === i ? { ...d, [field]: val } : d) }));
  };

  const changeCmdo = <K extends keyof CmdoForm>(k: K, v: CmdoForm[K]) => {
    setCmdoForm(f => ({ ...f, [k]: v }));
    if (k === 'nome') setCmdoErr({});
  };

  // ── ANUAL 2026 / 2027 handlers ───────────────────────────────────────────

  const openAnualView = (r: DispensaAnual) => {
    setAnualForm({ ...r, dispensas: r.dispensas.map(d => ({ ...d })) });
    setAnualErr({});
    setAnualModal({ mode: 'view', item: r });
  };

  const openAnualEdit = (r: DispensaAnual) => {
    setAnualForm({ ...r, dispensas: r.dispensas.map(d => ({ ...d })) });
    setAnualErr({});
    setAnualModal({ mode: 'edit', item: r });
  };

  const saveAnual = () => {
    if (!anualForm.nome.trim()) { setAnualErr({ nome: 'Nome obrigatório' }); return; }
    const cleaned = { ...anualForm, dispensas: anualForm.dispensas.map(d => ({ ...d })) };
    if (anualModal?.mode === 'create') {
      const id = nextId();
      setAnualAtual(d => reorderToOrd([...d, { ...cleaned, id }], id));
    } else if (anualModal?.mode === 'edit' && anualModal.item) {
      const id = anualModal.item.id;
      setAnualAtual(d => reorderToOrd(d.map(r => r.id === id ? { ...cleaned, id } : r), id));
    }
    setAnualModal(null);
  };

  const deleteAnual = () => {
    if (!delAnual) return;
    setAnualAtual(d => normalizeOrd(d.filter(r => r.id !== delAnual.id)));
    setDelAnual(null);
  };

  const changeAnualDisp = (i: number, field: 'data' | 'dopm', val: string) => {
    setAnualForm(f => {
      const dispensas = f.dispensas.map((d, idx) => idx === i ? { ...d, [field]: val } : d);
      return { ...f, dispensas };
    });
  };

  // ── tab badge counts
  const cmdoComCount = useMemo(() => cmdoAtual.filter(hasCmdo).length, [cmdoAtual]);
  const outrasComCount = useMemo(() => outrasAtual.filter(hasOutras).length, [outrasAtual]);
  const anualComCount = useMemo(() => anualAtual.filter(hasAnual).length, [anualAtual]);

  const totaisPorPessoa = useMemo(
    () => calcularTotais(cmdoAtual, outrasAtual, anualAtual, ano),
    [ano, cmdoAtual, outrasAtual, anualAtual],
  );
  const dadosAnos = useMemo<DadosAno[]>(() => [
    { ano: 2026, cmdo: cmdoData, outras: outrasData, anual: anualData },
    { ano: 2027, cmdo: cmdo2027Data, outras: outras2027Data, anual: anual2027Data },
  ], [cmdoData, outrasData, anualData, cmdo2027Data, outras2027Data, anual2027Data]);

  const totalBadge = (r: { rg: string; nome: string }) => {
    const total = totaisPorPessoa.get(pessoaKey(r)) || 0;
    const color = total >= 15 ? '#ef4444' : total >= 12 ? '#f59e0b' : 'var(--adm-accent)';
    return <span className="inline-flex rounded-full border px-2 py-0.5 text-xs font-bold tabular-nums"
      style={{ color, borderColor: color, background: `color-mix(in srgb, ${color} 12%, transparent)` }}>{total}/15</span>;
  };

  // ── render ─────────────────────────────────────────────────────────────────

  return (
    <div className="flex flex-col h-full">

      {/* toolbar */}
      <div className="flex flex-wrap items-center gap-3 mb-5">
        <button onClick={onBack}
          className="flex items-center gap-1.5 transition-colors text-base font-medium"
          style={{ color: 'var(--adm-muted)' }}
          onMouseEnter={e => (e.currentTarget.style.color = 'var(--adm-text)')}
          onMouseLeave={e => (e.currentTarget.style.color = 'var(--adm-muted)')}>
          <ArrowLeft size={17} /> Módulos
        </button>
        <span style={{ color: 'var(--adm-border)' }} className="hidden sm:block">|</span>
        <h3 className="font-bold text-2xl flex-1" style={{ color: 'var(--adm-text)' }}>
          Dispensa Recompensa — {ano}
        </h3>

        {/* export */}
        <div className="relative">
          <button onClick={() => setShowExport(v => !v)}
            className="flex items-center gap-2 border rounded-lg px-3 py-2 text-sm font-medium transition-colors"
            style={{ borderColor: 'var(--adm-border)', color: 'var(--adm-muted)', background: 'var(--adm-input)' }}>
            <Download size={15} /> Exportar
          </button>
          {showExport && (
            <div className="absolute right-0 top-full mt-1 rounded-xl shadow-2xl z-20 w-56 py-1.5 overflow-hidden"
              style={{ background: 'var(--adm-dropdown)', border: '1px solid var(--adm-border)' }}>
              <button onClick={() => { exportXLSX(dadosAnos); setShowExport(false); }}
                className="adm-drop-item flex items-center gap-3 w-full px-4 py-3 text-sm transition-colors"
                style={{ color: 'var(--adm-text)' }}>
                <FileSpreadsheet size={15} className="text-emerald-400" /> XLSX (todas as abas)
              </button>
              <button onClick={() => { exportPrint(dadosAnos); setShowExport(false); }}
                className="adm-drop-item flex items-center gap-3 w-full px-4 py-3 text-sm transition-colors"
                style={{ color: 'var(--adm-text)' }}>
                <Printer size={15} style={{ color: 'var(--adm-muted)' }} /> Imprimir / PDF
              </button>
            </div>
          )}
        </div>

        {canCreate && (
          <button onClick={openGeralCreate}
            className="flex items-center gap-2 bg-cpe-red hover:bg-cpe-red/80 text-white text-sm font-semibold px-4 py-2 rounded-lg transition-colors">
            <Plus size={15} /> Novo Registro Geral
          </button>
        )}
      </div>

      {/* submódulos por exercício */}
      <div className="flex flex-wrap items-center gap-2 mb-4 rounded-xl border p-2"
        style={{ borderColor: 'var(--adm-border)', background: 'var(--adm-input)' }}>
        <span className="px-2 text-sm font-semibold" style={{ color: 'var(--adm-muted)' }}>Exercício:</span>
        {([2026, 2027] as Ano[]).map(item => {
          const active = ano === item;
          return (
            <button key={item} onClick={() => { setAno(item); setSearch(''); setSoComDispensa(false); }}
              className="px-5 py-2 rounded-lg text-sm font-bold border transition-colors"
              style={{
                borderColor: active ? 'var(--adm-accent)' : 'var(--adm-border)',
                color: active ? '#fff' : 'var(--adm-muted)',
                background: active ? 'var(--adm-accent)' : 'transparent',
              }}>
              {item}
            </button>
          );
        })}
      </div>

      {/* abas do exercício selecionado */}
      <div className="flex flex-wrap gap-2 mb-4">
        {(['cmdo', 'outras', 'anual'] as Tab[]).map(t => {
          const active = tab === t;
          const label = t === 'cmdo' ? 'CMDO GERAL' : t === 'outras' ? 'OUTRAS DISPENSAS' : 'ANUAL';
          const count = t === 'cmdo' ? cmdoComCount
            : t === 'outras' ? outrasComCount : anualComCount;
          return (
            <button key={t} onClick={() => setTab(t)}
              className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-semibold border transition-colors"
              style={{
                borderColor: active ? 'var(--adm-accent)' : 'var(--adm-border)',
                color:       active ? 'var(--adm-accent)' : 'var(--adm-muted)',
                background:  active ? 'color-mix(in srgb, var(--adm-accent) 10%, transparent)' : 'var(--adm-input)',
              }}>
              {label}
              <span className="px-1.5 py-0.5 rounded text-xs font-bold"
                style={{ background: active ? 'var(--adm-accent)' : 'var(--adm-border)', color: active ? '#fff' : 'var(--adm-muted)' }}>
                {count}
              </span>
            </button>
          );
        })}
      </div>

      {/* search + filter */}
      <div className="flex gap-3 mb-4">
        <div className="relative flex-1">
          <Search size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2" style={{ color: 'var(--adm-muted)' }} />
          <input type="text" value={search} onChange={e => setSearch(e.target.value)}
            placeholder="Buscar por nome, posto, RG…"
            className="adm-input w-full rounded-xl pl-10 pr-10 py-3 text-sm border"
            style={{ background: 'var(--adm-input)', color: 'var(--adm-text)', border: '1px solid var(--adm-border)' }} />
          {search && (
            <button onClick={() => setSearch('')} className="absolute right-3 top-1/2 -translate-y-1/2"
              style={{ color: 'var(--adm-muted)' }}><X size={15} /></button>
          )}
        </div>
        <button onClick={() => setSoComDispensa(v => !v)}
          className="flex items-center gap-2 px-3 py-2 rounded-xl border text-sm font-medium transition-colors whitespace-nowrap"
          style={{
            borderColor: soComDispensa ? 'var(--adm-accent)' : 'var(--adm-border)',
            color:       soComDispensa ? 'var(--adm-accent)' : 'var(--adm-muted)',
            background:  soComDispensa ? 'color-mix(in srgb, var(--adm-accent) 10%, transparent)' : 'var(--adm-input)',
          }}>
          Só com dispensa
        </button>
      </div>

      {/* ── CMDO GERAL table ─────────────────────────────────────────────────── */}
      {tab === 'cmdo' && (
        <div className="flex-1 overflow-auto rounded-xl border" style={{ borderColor: 'var(--adm-border)' }}>
          <table className="w-full text-sm" style={{ minWidth: 820 }}>
            <thead className="sticky top-0 z-10" style={{ background: 'var(--adm-tbl-head)' }}>
              <tr className="text-xs font-semibold uppercase tracking-wide" style={{ color: 'var(--adm-muted)' }}>
                <th className="px-3 py-3.5 text-left w-10">Ord</th>
                <th className="px-3 py-3.5 text-left">Posto/Grad.</th>
                <th className="px-3 py-3.5 text-left">RG</th>
                <th className="px-3 py-3.5 text-left">Nome</th>
                <th className="px-3 py-3.5 text-left">Período</th>
                <th className="px-3 py-3.5 text-left">DOPM</th>
                <th className="px-3 py-3.5 text-left">Nº SEI</th>
                <th className="px-3 py-3.5 text-center whitespace-nowrap">Total anual</th>
                <th className="px-3 py-3.5 text-center w-28">Ações</th>
              </tr>
            </thead>
            <tbody>
              {filteredCmdo.map((r, i) => (
                <tr key={r.id} className="adm-row border-t transition-colors"
                  style={{
                    borderColor: 'var(--adm-border)',
                    background: i % 2 === 0 ? 'var(--adm-row-even)' : 'transparent',
                  }}>
                  <td className="px-3 py-3 tabular-nums text-xs" style={{ color: 'var(--adm-subtle)' }}>{r.ord}</td>
                  <td className="px-3 py-3 whitespace-nowrap text-xs font-medium" style={{ color: 'var(--adm-muted)' }}>{r.posto}</td>
                  <td className="px-3 py-3 tabular-nums text-xs" style={{ color: 'var(--adm-muted)' }}>{r.rg}</td>
                  <td className="px-3 py-3 font-semibold" style={{ color: 'var(--adm-text)' }}>{r.nome}</td>
                  <td className="px-3 py-3 whitespace-nowrap tabular-nums text-xs" style={{ color: r.periodo ? 'var(--adm-text)' : 'var(--adm-subtle)' }}>
                    {r.periodo || '—'}
                  </td>
                  <td className="px-3 py-3 whitespace-nowrap">
                    {r.dopm ? (
                      <span className={`text-xs px-2 py-0.5 rounded-full font-semibold ${
                        r.dopm === 'CHOA'
                          ? 'bg-amber-500/15 text-amber-400 border border-amber-500/30'
                          : 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30'
                      }`}>{r.dopm}</span>
                    ) : <span style={{ color: 'var(--adm-subtle)' }}>—</span>}
                  </td>
                  <td className="px-3 py-3 tabular-nums text-xs" style={{ color: 'var(--adm-muted)' }}>
                    {r.sei || <span style={{ color: 'var(--adm-subtle)' }}>—</span>}
                  </td>
                  <td className="px-3 py-3 text-center">{totalBadge(r)}</td>
                  <td className="px-3 py-3">
                    <div className="flex items-center justify-center gap-0.5">
                      <button onClick={() => openCmdoView(r)} title="Visualizar"
                        className="p-1.5 rounded-lg hover:bg-blue-400/10 text-blue-400 opacity-70 hover:opacity-100 transition-colors">
                        <Eye size={15} />
                      </button>
                      {canEdit && (
                        <button onClick={() => openCmdoEdit(r)} title="Editar"
                          className="p-1.5 rounded-lg hover:bg-amber-400/10 text-amber-400 opacity-70 hover:opacity-100 transition-colors">
                          <Pencil size={15} />
                        </button>
                      )}
                      {canDelete && (
                        <button onClick={() => setDelCmdo(r)} title="Excluir"
                          className="p-1.5 rounded-lg hover:bg-cpe-red/10 text-cpe-red opacity-70 hover:opacity-100 transition-colors">
                          <Trash2 size={15} />
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
              {filteredCmdo.length === 0 && (
                <tr>
                  <td colSpan={9} className="px-4 py-20 text-center text-base" style={{ color: 'var(--adm-subtle)' }}>
                    Nenhum registro encontrado.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {/* ── OUTRAS DISPENSAS table ─────────────────────────────────────────── */}
      {tab === 'outras' && (
        <div className="flex-1 overflow-auto rounded-xl border" style={{ borderColor: 'var(--adm-border)' }}>
          <table className="w-full text-sm" style={{ minWidth: 760 }}>
            <thead className="sticky top-0 z-10" style={{ background: 'var(--adm-tbl-head)' }}>
              <tr className="text-xs font-semibold uppercase tracking-wide" style={{ color: 'var(--adm-muted)' }}>
                <th className="px-3 py-3.5 text-left w-10">Ord</th>
                <th className="px-3 py-3.5 text-left">Posto/Grad.</th>
                <th className="px-3 py-3.5 text-left">RG</th>
                <th className="px-3 py-3.5 text-left">Nome</th>
                <th className="px-3 py-3.5 text-left">Dispensas (Data / DOPM)</th>
                <th className="px-3 py-3.5 text-center whitespace-nowrap">Total anual</th>
                <th className="px-3 py-3.5 text-center w-28">Ações</th>
              </tr>
            </thead>
            <tbody>
              {filteredOutras.map((r, i) => {
                const filled = getOutrasDispensas(r).filter(d => d.data || d.dopm);
                return (
                  <tr key={r.id} className="adm-row border-t transition-colors"
                    style={{ borderColor: 'var(--adm-border)', background: i % 2 === 0 ? 'var(--adm-row-even)' : 'transparent' }}>
                    <td className="px-3 py-3 tabular-nums text-xs" style={{ color: 'var(--adm-subtle)' }}>{r.ord}</td>
                    <td className="px-3 py-3 whitespace-nowrap text-xs font-medium" style={{ color: 'var(--adm-muted)' }}>{r.posto}</td>
                    <td className="px-3 py-3 tabular-nums text-xs" style={{ color: 'var(--adm-muted)' }}>{r.rg}</td>
                    <td className="px-3 py-3 font-semibold" style={{ color: 'var(--adm-text)' }}>{r.nome}</td>
                    <td className="px-3 py-3">
                      {filled.length ? (
                        <div className="flex flex-wrap gap-1">
                          {filled.map((d, idx) => (
                            <span key={idx} className="text-xs px-2 py-0.5 rounded-full font-semibold bg-violet-500/15 text-violet-400 border border-violet-500/30 whitespace-nowrap">
                              {[d.data, d.dopm].filter(Boolean).join(' — ')}
                            </span>
                          ))}
                        </div>
                      ) : <span className="text-xs" style={{ color: 'var(--adm-subtle)' }}>—</span>}
                    </td>
                    <td className="px-3 py-3 text-center">{totalBadge(r)}</td>
                    <td className="px-3 py-3">
                      <div className="flex items-center justify-center gap-0.5">
                        <button onClick={() => openOutras(r, 'view')} title="Visualizar"
                          className="p-1.5 rounded-lg hover:bg-blue-400/10 text-blue-400 opacity-70 hover:opacity-100 transition-colors"><Eye size={15} /></button>
                        {canEdit && <button onClick={() => openOutras(r, 'edit')} title="Editar"
                          className="p-1.5 rounded-lg hover:bg-amber-400/10 text-amber-400 opacity-70 hover:opacity-100 transition-colors"><Pencil size={15} /></button>}
                        {canDelete && <button onClick={() => setDelOutras(r)} title="Excluir"
                          className="p-1.5 rounded-lg hover:bg-cpe-red/10 text-cpe-red opacity-70 hover:opacity-100 transition-colors"><Trash2 size={15} /></button>}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {filteredOutras.length === 0 && (
                <tr><td colSpan={7} className="px-4 py-20 text-center text-base" style={{ color: 'var(--adm-subtle)' }}>Nenhum registro encontrado.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {/* ── ANUAL table ────────────────────────────────────────────────────────── */}
      {tab === 'anual' && (
        <div className="flex-1 overflow-auto rounded-xl border" style={{ borderColor: 'var(--adm-border)' }}>
          <table className="w-full text-sm" style={{ minWidth: 680 }}>
            <thead className="sticky top-0 z-10" style={{ background: 'var(--adm-tbl-head)' }}>
              <tr className="text-xs font-semibold uppercase tracking-wide" style={{ color: 'var(--adm-muted)' }}>
                <th className="px-3 py-3.5 text-left w-10">Ord</th>
                <th className="px-3 py-3.5 text-left">Posto/Grad.</th>
                <th className="px-3 py-3.5 text-left">RG</th>
                <th className="px-3 py-3.5 text-left">Nome</th>
                <th className="px-3 py-3.5 text-left">Dispensas (Data / DOPM)</th>
                <th className="px-3 py-3.5 text-center whitespace-nowrap">Total anual</th>
                <th className="px-3 py-3.5 text-center w-28">Ações</th>
              </tr>
            </thead>
            <tbody>
              {filteredAnual.map((r, i) => {
                const filled = r.dispensas.filter(d => d.data);
                return (
                  <tr key={r.id} className="adm-row border-t transition-colors"
                    style={{
                      borderColor: 'var(--adm-border)',
                      background: i % 2 === 0 ? 'var(--adm-row-even)' : 'transparent',
                    }}>
                    <td className="px-3 py-3 tabular-nums text-xs" style={{ color: 'var(--adm-subtle)' }}>{r.ord}</td>
                    <td className="px-3 py-3 whitespace-nowrap text-xs font-medium" style={{ color: 'var(--adm-muted)' }}>{r.posto}</td>
                    <td className="px-3 py-3 tabular-nums text-xs" style={{ color: 'var(--adm-muted)' }}>{r.rg}</td>
                    <td className="px-3 py-3 font-semibold" style={{ color: 'var(--adm-text)' }}>{r.nome}</td>
                    <td className="px-3 py-3">
                      {filled.length > 0 ? (
                        <div className="flex flex-wrap gap-1">
                          {filled.map((d, idx) => (
                            <span key={idx} className="text-xs px-2 py-0.5 rounded-full font-semibold bg-blue-500/15 text-blue-400 border border-blue-500/30 whitespace-nowrap">
                              {d.data} — {d.dopm}
                            </span>
                          ))}
                        </div>
                      ) : (
                        <span className="text-xs" style={{ color: 'var(--adm-subtle)' }}>—</span>
                      )}
                    </td>
                    <td className="px-3 py-3 text-center">{totalBadge(r)}</td>
                    <td className="px-3 py-3">
                      <div className="flex items-center justify-center gap-0.5">
                        <button onClick={() => openAnualView(r)} title="Visualizar"
                          className="p-1.5 rounded-lg hover:bg-blue-400/10 text-blue-400 opacity-70 hover:opacity-100 transition-colors">
                          <Eye size={15} />
                        </button>
                        {canEdit && (
                          <button onClick={() => openAnualEdit(r)} title="Editar"
                            className="p-1.5 rounded-lg hover:bg-amber-400/10 text-amber-400 opacity-70 hover:opacity-100 transition-colors">
                            <Pencil size={15} />
                          </button>
                        )}
                        {canDelete && (
                          <button onClick={() => setDelAnual(r)} title="Excluir"
                            className="p-1.5 rounded-lg hover:bg-cpe-red/10 text-cpe-red opacity-70 hover:opacity-100 transition-colors">
                            <Trash2 size={15} />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {filteredAnual.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-4 py-20 text-center text-base" style={{ color: 'var(--adm-subtle)' }}>
                    Nenhum registro encontrado.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {/* ── cadastro geral nas três abas ─────────────────────────────────────── */}
      {geralModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
          <div className="w-full max-w-lg rounded-2xl shadow-2xl border"
            style={{ background: 'var(--adm-modal)', borderColor: 'var(--adm-border)' }}>
            <div className="flex items-center justify-between px-6 py-4 border-b" style={{ borderColor: 'var(--adm-border)' }}>
              <div>
                <h4 className="font-bold text-xl" style={{ color: 'var(--adm-text)' }}>Novo Registro Geral</h4>
                <p className="text-sm mt-1" style={{ color: 'var(--adm-muted)' }}>
                  O registro será incluído nas três abas do exercício selecionado.
                </p>
              </div>
              <button onClick={() => setGeralModal(false)} style={{ color: 'var(--adm-muted)' }}><X size={22} /></button>
            </div>

            <div className="px-6 py-5 grid grid-cols-2 gap-4">
              <div>
                <label className="block text-sm font-semibold mb-1.5" style={{ color: 'var(--adm-muted)' }}>Exercício</label>
                <select value={geralForm.ano} onChange={e => changeGeralAno(Number(e.target.value) as Ano)}
                  className={inputCls()} style={fs}>
                  <option value={2026}>2026</option>
                  <option value={2027}>2027</option>
                </select>
              </div>
              <div>
                <label className="block text-sm font-semibold mb-1.5" style={{ color: 'var(--adm-muted)' }}>Ord</label>
                <input type="number" min={1} value={geralForm.ord}
                  onChange={e => setGeralForm(form => ({ ...form, ord: +e.target.value }))}
                  className={inputCls()} style={fs} />
              </div>
              <div>
                <label className="block text-sm font-semibold mb-1.5" style={{ color: 'var(--adm-muted)' }}>Posto/Grad.</label>
                <input type="text" value={geralForm.posto}
                  onChange={e => setGeralForm(form => ({ ...form, posto: e.target.value }))}
                  placeholder="CB PM" className={inputCls()} style={fs} />
              </div>
              <div>
                <label className="block text-sm font-semibold mb-1.5" style={{ color: 'var(--adm-muted)' }}>RG</label>
                <input type="text" value={geralForm.rg}
                  onChange={e => setGeralForm(form => ({ ...form, rg: e.target.value }))}
                  className={inputCls()} style={fs} />
              </div>
              <div className="col-span-2">
                <label className="block text-sm font-semibold mb-1.5" style={{ color: 'var(--adm-muted)' }}>Nome</label>
                <input type="text" value={geralForm.nome}
                  onChange={e => { setGeralForm(form => ({ ...form, nome: e.target.value })); setGeralErr({}); }}
                  className={inputCls(geralErr.nome)}
                  style={{ ...fs, ...(geralErr.nome ? { borderColor: '#ef4444' } : {}) }} />
                {geralErr.nome && (
                  <p className="text-sm mt-1 text-red-400 flex items-center gap-1"><AlertCircle size={13} /> {geralErr.nome}</p>
                )}
              </div>
            </div>

            <div className="flex justify-end gap-3 px-6 pb-5">
              <button onClick={() => setGeralModal(false)}
                className="px-5 py-2.5 text-base rounded-lg border transition-colors"
                style={{ borderColor: 'var(--adm-border)', color: 'var(--adm-muted)', background: 'transparent' }}>
                Cancelar
              </button>
              <button onClick={saveGeral}
                className="flex items-center gap-2 px-5 py-2.5 text-base font-semibold text-white bg-cpe-red hover:bg-cpe-red/80 rounded-lg transition-colors">
                <Save size={16} /> Criar nas 3 abas
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── CMDO GERAL modal ─────────────────────────────────────────────────── */}
      {cmdoModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
          <div className="w-full max-w-lg rounded-2xl shadow-2xl border"
            style={{ background: 'var(--adm-modal)', borderColor: 'var(--adm-border)' }}>

            <div className="flex items-center justify-between px-6 py-4 border-b" style={{ borderColor: 'var(--adm-border)' }}>
              <h4 className="font-bold text-xl" style={{ color: 'var(--adm-text)' }}>
                {cmdoModal.mode === 'create' ? `Novo Registro — CMDO GERAL ${ano}`
                  : cmdoModal.mode === 'edit' ? `Editar — CMDO GERAL ${ano}`
                  : `Visualizar — CMDO GERAL ${ano}`}
              </h4>
              <button onClick={() => setCmdoModal(null)} style={{ color: 'var(--adm-muted)' }}><X size={22} /></button>
            </div>

            <div className="px-6 py-5 grid grid-cols-2 gap-4 max-h-[70vh] overflow-y-auto">
              {/* Ord */}
              <div>
                <label className="block text-sm font-semibold mb-1.5" style={{ color: 'var(--adm-muted)' }}>Ord</label>
                <input type="number" value={cmdoForm.ord}
                  onChange={e => changeCmdo('ord', +e.target.value)}
                  readOnly={cmdoModal.mode === 'view'}
                  className={inputCls()} style={cmdoModal.mode === 'view' ? roS : fs} />
              </div>
              {/* Posto */}
              <div>
                <label className="block text-sm font-semibold mb-1.5" style={{ color: 'var(--adm-muted)' }}>Posto/Grad.</label>
                <input type="text" value={cmdoForm.posto}
                  onChange={e => changeCmdo('posto', e.target.value)}
                  readOnly={cmdoModal.mode === 'view'} placeholder="CAP PM"
                  className={inputCls()} style={cmdoModal.mode === 'view' ? roS : fs} />
              </div>
              {/* RG */}
              <div>
                <label className="block text-sm font-semibold mb-1.5" style={{ color: 'var(--adm-muted)' }}>RG</label>
                <input type="text" value={cmdoForm.rg}
                  onChange={e => changeCmdo('rg', e.target.value)}
                  readOnly={cmdoModal.mode === 'view'}
                  className={inputCls()} style={cmdoModal.mode === 'view' ? roS : fs} />
              </div>
              {/* Nome */}
              <div>
                <label className="block text-sm font-semibold mb-1.5" style={{ color: 'var(--adm-muted)' }}>Nome</label>
                <input type="text" value={cmdoForm.nome}
                  onChange={e => changeCmdo('nome', e.target.value)}
                  readOnly={cmdoModal.mode === 'view'}
                  className={inputCls(cmdoErr.nome)}
                  style={cmdoModal.mode === 'view' ? roS : { ...fs, ...(cmdoErr.nome ? { borderColor: '#ef4444' } : {}) }} />
                {cmdoErr.nome && (
                  <p className="text-sm mt-1 text-red-400 flex items-center gap-1"><AlertCircle size={13} /> {cmdoErr.nome}</p>
                )}
              </div>
              {/* Período */}
              <div>
                <label className="block text-sm font-semibold mb-1.5" style={{ color: 'var(--adm-muted)' }}>Período</label>
                <input type="text" value={cmdoForm.periodo}
                  onChange={e => changeCmdo('periodo', e.target.value)}
                  readOnly={cmdoModal.mode === 'view'} placeholder="DD/MM a DD/MM"
                  className={inputCls()} style={cmdoModal.mode === 'view' ? roS : fs} />
              </div>
              {/* DOPM */}
              <div>
                <label className="block text-sm font-semibold mb-1.5" style={{ color: 'var(--adm-muted)' }}>DOPM</label>
                <input type="text" value={cmdoForm.dopm}
                  onChange={e => changeCmdo('dopm', e.target.value)}
                  readOnly={cmdoModal.mode === 'view'} placeholder={`67/${ano} ou CHOA`}
                  className={inputCls()} style={cmdoModal.mode === 'view' ? roS : fs} />
              </div>
              {/* SEI */}
              <div className="col-span-2">
                <label className="block text-sm font-semibold mb-1.5" style={{ color: 'var(--adm-muted)' }}>Nº SEI DO ITEM</label>
                <input type="text" value={cmdoForm.sei}
                  onChange={e => changeCmdo('sei', e.target.value)}
                  readOnly={cmdoModal.mode === 'view'} placeholder={`${ano}00002000000`}
                  className={inputCls()} style={cmdoModal.mode === 'view' ? roS : fs} />
              </div>
            </div>

            {cmdoModal.mode !== 'view' && (
              <div className="flex justify-end gap-3 px-6 pb-5">
                <button onClick={() => setCmdoModal(null)}
                  className="px-5 py-2.5 text-base rounded-lg border transition-colors"
                  style={{ borderColor: 'var(--adm-border)', color: 'var(--adm-muted)', background: 'transparent' }}>
                  Cancelar
                </button>
                <button onClick={saveCmdo}
                  className="flex items-center gap-2 px-5 py-2.5 text-base font-semibold text-white bg-cpe-red hover:bg-cpe-red/80 rounded-lg transition-colors">
                  <Save size={16} /> Salvar
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ── OUTRAS DISPENSAS modal ─────────────────────────────────────────── */}
      {outrasModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
          <div className="w-full max-w-2xl rounded-2xl shadow-2xl border"
            style={{ background: 'var(--adm-modal)', borderColor: 'var(--adm-border)' }}>
            <div className="flex items-center justify-between px-6 py-4 border-b" style={{ borderColor: 'var(--adm-border)' }}>
              <h4 className="font-bold text-xl" style={{ color: 'var(--adm-text)' }}>
                {outrasModal.mode === 'create' ? `Novo Registro — OUTRAS DISPENSAS ${ano}`
                  : outrasModal.mode === 'edit' ? `Editar — OUTRAS DISPENSAS ${ano}`
                  : `Visualizar — OUTRAS DISPENSAS ${ano}`}
              </h4>
              <button onClick={() => setOutrasModal(null)} style={{ color: 'var(--adm-muted)' }}><X size={22} /></button>
            </div>

            <div className="px-6 py-5 max-h-[70vh] overflow-y-auto space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-semibold mb-1.5" style={{ color: 'var(--adm-muted)' }}>Ord</label>
                  <input type="number" value={outrasForm.ord}
                    onChange={e => setOutrasForm(f => ({ ...f, ord: +e.target.value }))}
                    readOnly={outrasModal.mode === 'view'} className={inputCls()}
                    style={outrasModal.mode === 'view' ? roS : fs} />
                </div>
                <div>
                  <label className="block text-sm font-semibold mb-1.5" style={{ color: 'var(--adm-muted)' }}>Posto/Grad.</label>
                  <input type="text" value={outrasForm.posto}
                    onChange={e => setOutrasForm(f => ({ ...f, posto: e.target.value }))}
                    readOnly={outrasModal.mode === 'view'} placeholder="CB PM" className={inputCls()}
                    style={outrasModal.mode === 'view' ? roS : fs} />
                </div>
                <div>
                  <label className="block text-sm font-semibold mb-1.5" style={{ color: 'var(--adm-muted)' }}>RG</label>
                  <input type="text" value={outrasForm.rg}
                    onChange={e => setOutrasForm(f => ({ ...f, rg: e.target.value }))}
                    readOnly={outrasModal.mode === 'view'} className={inputCls()}
                    style={outrasModal.mode === 'view' ? roS : fs} />
                </div>
                <div>
                  <label className="block text-sm font-semibold mb-1.5" style={{ color: 'var(--adm-muted)' }}>Nome</label>
                  <input type="text" value={outrasForm.nome}
                    onChange={e => { setOutrasForm(f => ({ ...f, nome: e.target.value })); setOutrasErr({}); }}
                    readOnly={outrasModal.mode === 'view'} className={inputCls(outrasErr.nome)}
                    style={outrasModal.mode === 'view' ? roS : { ...fs, ...(outrasErr.nome ? { borderColor: '#ef4444' } : {}) }} />
                  {outrasErr.nome && <p className="text-sm mt-1 text-red-400 flex items-center gap-1"><AlertCircle size={13} /> {outrasErr.nome}</p>}
                </div>
              </div>

              <div>
                <p className="text-sm font-semibold mb-2" style={{ color: 'var(--adm-muted)' }}>Dispensas (até 5)</p>
                <div className="space-y-3">
                  {outrasForm.dispensas.map((d, idx) => (
                    <div key={idx} className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <div>
                        <label className="block text-xs mb-1" style={{ color: 'var(--adm-subtle)' }}>Data {idx + 1}</label>
                        <input type="text" value={d.data} onChange={e => changeOutrasDisp(idx, 'data', e.target.value)}
                          readOnly={outrasModal.mode === 'view'} placeholder="DD/MM" className={inputCls()}
                          style={outrasModal.mode === 'view' ? roS : fs} />
                      </div>
                      <div>
                        <label className="block text-xs mb-1" style={{ color: 'var(--adm-subtle)' }}>DOPM {idx + 1}</label>
                        <input type="text" value={d.dopm} onChange={e => changeOutrasDisp(idx, 'dopm', e.target.value)}
                          readOnly={outrasModal.mode === 'view'} placeholder={`67/${ano}`} className={inputCls()}
                          style={outrasModal.mode === 'view' ? roS : fs} />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {outrasModal.mode !== 'view' && (
              <div className="flex justify-end gap-3 px-6 pb-5">
                <button onClick={() => setOutrasModal(null)} className="px-5 py-2.5 text-base rounded-lg border transition-colors"
                  style={{ borderColor: 'var(--adm-border)', color: 'var(--adm-muted)', background: 'transparent' }}>Cancelar</button>
                <button onClick={saveOutras}
                  className="flex items-center gap-2 px-5 py-2.5 text-base font-semibold text-white bg-cpe-red hover:bg-cpe-red/80 rounded-lg transition-colors">
                  <Save size={16} /> Salvar
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ── ANUAL modal ─────────────────────────────────────────────────────── */}
      {anualModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
          <div className="w-full max-w-lg rounded-2xl shadow-2xl border"
            style={{ background: 'var(--adm-modal)', borderColor: 'var(--adm-border)' }}>

            <div className="flex items-center justify-between px-6 py-4 border-b" style={{ borderColor: 'var(--adm-border)' }}>
              <h4 className="font-bold text-xl" style={{ color: 'var(--adm-text)' }}>
                {anualModal.mode === 'create' ? `Novo Registro — ANUAL ${ano}`
                  : anualModal.mode === 'edit' ? `Editar — ANUAL ${ano}`
                  : `Visualizar — ANUAL ${ano}`}
              </h4>
              <button onClick={() => setAnualModal(null)} style={{ color: 'var(--adm-muted)' }}><X size={22} /></button>
            </div>

            <div className="px-6 py-5 max-h-[70vh] overflow-y-auto space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-semibold mb-1.5" style={{ color: 'var(--adm-muted)' }}>Ord</label>
                  <input type="number" value={anualForm.ord}
                    onChange={e => setAnualForm(f => ({ ...f, ord: +e.target.value }))}
                    readOnly={anualModal.mode === 'view'}
                    className={inputCls()} style={anualModal.mode === 'view' ? roS : fs} />
                </div>
                <div>
                  <label className="block text-sm font-semibold mb-1.5" style={{ color: 'var(--adm-muted)' }}>Posto/Grad.</label>
                  <input type="text" value={anualForm.posto}
                    onChange={e => setAnualForm(f => ({ ...f, posto: e.target.value }))}
                    readOnly={anualModal.mode === 'view'} placeholder="CB PM"
                    className={inputCls()} style={anualModal.mode === 'view' ? roS : fs} />
                </div>
                <div>
                  <label className="block text-sm font-semibold mb-1.5" style={{ color: 'var(--adm-muted)' }}>RG</label>
                  <input type="text" value={anualForm.rg}
                    onChange={e => setAnualForm(f => ({ ...f, rg: e.target.value }))}
                    readOnly={anualModal.mode === 'view'}
                    className={inputCls()} style={anualModal.mode === 'view' ? roS : fs} />
                </div>
                <div>
                  <label className="block text-sm font-semibold mb-1.5" style={{ color: 'var(--adm-muted)' }}>Nome</label>
                  <input type="text" value={anualForm.nome}
                    onChange={e => { setAnualForm(f => ({ ...f, nome: e.target.value })); setAnualErr({}); }}
                    readOnly={anualModal.mode === 'view'}
                    className={inputCls(anualErr.nome)}
                    style={anualModal.mode === 'view' ? roS : { ...fs, ...(anualErr.nome ? { borderColor: '#ef4444' } : {}) }} />
                  {anualErr.nome && (
                    <p className="text-sm mt-1 text-red-400 flex items-center gap-1"><AlertCircle size={13} /> {anualErr.nome}</p>
                  )}
                </div>
              </div>

              {/* 5 DATA/DOPM pairs */}
              <div>
                <p className="text-sm font-semibold mb-2" style={{ color: 'var(--adm-muted)' }}>Dispensas (até 5)</p>
                <div className="space-y-2">
                  {anualForm.dispensas.map((d, idx) => (
                    <div key={idx} className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="block text-xs mb-1" style={{ color: 'var(--adm-subtle)' }}>Data {idx + 1}</label>
                        <input type="text" value={d.data}
                          onChange={e => changeAnualDisp(idx, 'data', e.target.value)}
                          readOnly={anualModal.mode === 'view'} placeholder="DD/MM"
                          className={inputCls()} style={anualModal.mode === 'view' ? roS : fs} />
                      </div>
                      <div>
                        <label className="block text-xs mb-1" style={{ color: 'var(--adm-subtle)' }}>DOPM {idx + 1}</label>
                        <input type="text" value={d.dopm}
                          onChange={e => changeAnualDisp(idx, 'dopm', e.target.value)}
                          readOnly={anualModal.mode === 'view'} placeholder={`31/${ano}`}
                          className={inputCls()} style={anualModal.mode === 'view' ? roS : fs} />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {anualModal.mode !== 'view' && (
              <div className="flex justify-end gap-3 px-6 pb-5">
                <button onClick={() => setAnualModal(null)}
                  className="px-5 py-2.5 text-base rounded-lg border transition-colors"
                  style={{ borderColor: 'var(--adm-border)', color: 'var(--adm-muted)', background: 'transparent' }}>
                  Cancelar
                </button>
                <button onClick={saveAnual}
                  className="flex items-center gap-2 px-5 py-2.5 text-base font-semibold text-white bg-cpe-red hover:bg-cpe-red/80 rounded-lg transition-colors">
                  <Save size={16} /> Salvar
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ── delete confirm — CMDO ─────────────────────────────────────────────── */}
      {delCmdo && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
          <div className="w-full max-w-sm rounded-2xl shadow-2xl border p-6"
            style={{ background: 'var(--adm-modal)', borderColor: 'var(--adm-border)' }}>
            <h4 className="font-bold text-xl mb-2" style={{ color: 'var(--adm-text)' }}>Confirmar exclusão</h4>
            <p className="text-base mb-6" style={{ color: 'var(--adm-muted)' }}>
              Excluir registro de{' '}
              <span className="font-semibold" style={{ color: 'var(--adm-text)' }}>{delCmdo.nome}</span>?
            </p>
            <div className="flex gap-3 justify-end">
              <button onClick={() => setDelCmdo(null)}
                className="px-5 py-2.5 text-base rounded-lg border transition-colors"
                style={{ borderColor: 'var(--adm-border)', color: 'var(--adm-muted)', background: 'transparent' }}>
                Cancelar
              </button>
              <button onClick={deleteCmdo}
                className="flex items-center gap-2 px-5 py-2.5 text-base font-semibold text-white bg-cpe-red hover:bg-cpe-red/80 rounded-lg transition-colors">
                <Trash2 size={16} /> Excluir
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── delete confirm — OUTRAS DISPENSAS ──────────────────────────────── */}
      {delOutras && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
          <div className="w-full max-w-sm rounded-2xl shadow-2xl border p-6"
            style={{ background: 'var(--adm-modal)', borderColor: 'var(--adm-border)' }}>
            <h4 className="font-bold text-xl mb-2" style={{ color: 'var(--adm-text)' }}>Confirmar exclusão</h4>
            <p className="text-base mb-6" style={{ color: 'var(--adm-muted)' }}>
              Excluir registro de <span className="font-semibold" style={{ color: 'var(--adm-text)' }}>{delOutras.nome}</span>?
            </p>
            <div className="flex gap-3 justify-end">
              <button onClick={() => setDelOutras(null)} className="px-5 py-2.5 text-base rounded-lg border transition-colors"
                style={{ borderColor: 'var(--adm-border)', color: 'var(--adm-muted)', background: 'transparent' }}>Cancelar</button>
              <button onClick={deleteOutras}
                className="flex items-center gap-2 px-5 py-2.5 text-base font-semibold text-white bg-cpe-red hover:bg-cpe-red/80 rounded-lg transition-colors">
                <Trash2 size={16} /> Excluir
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── delete confirm — ANUAL ────────────────────────────────────────────── */}
      {delAnual && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
          <div className="w-full max-w-sm rounded-2xl shadow-2xl border p-6"
            style={{ background: 'var(--adm-modal)', borderColor: 'var(--adm-border)' }}>
            <h4 className="font-bold text-xl mb-2" style={{ color: 'var(--adm-text)' }}>Confirmar exclusão</h4>
            <p className="text-base mb-6" style={{ color: 'var(--adm-muted)' }}>
              Excluir registro de{' '}
              <span className="font-semibold" style={{ color: 'var(--adm-text)' }}>{delAnual.nome}</span>?
            </p>
            <div className="flex gap-3 justify-end">
              <button onClick={() => setDelAnual(null)}
                className="px-5 py-2.5 text-base rounded-lg border transition-colors"
                style={{ borderColor: 'var(--adm-border)', color: 'var(--adm-muted)', background: 'transparent' }}>
                Cancelar
              </button>
              <button onClick={deleteAnual}
                className="flex items-center gap-2 px-5 py-2.5 text-base font-semibold text-white bg-cpe-red hover:bg-cpe-red/80 rounded-lg transition-colors">
                <Trash2 size={16} /> Excluir
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
