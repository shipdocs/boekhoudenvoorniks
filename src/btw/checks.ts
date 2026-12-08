import { AssetService } from '../tax/assets';
import { accountOpenItems } from '../core-ledger/open-items';
import type { Db } from '../db/database';
import type { Ledger } from '../core-ledger/ledger';
import { ACCOUNTS } from '../core-ledger/accounts';
import { formatEuro, type Cents } from '../shared/money';
import { addDays, formatDateNl, periodFor, type IsoDate, type Period } from '../shared/dates';
import type { CarPrivateUse } from './car';
import { EU_B2C_THRESHOLD, EU_COUNTRIES, countryCode, isEuForGoods } from '../shared/vat';
import { korActive } from '../settings/settings';
import { BankPurchaseMatcher, purchaseSupplierName, type PurchaseProbe } from '../documents/bank-purchase-match';

/**
 * Controles vóór de btw-aangifte (#20): alles wat de aangifte fout kan maken. Blokkerende
 * controles moeten opgelost of bewust overgeslagen zijn voordat de aangifte als ingediend
 * gemarkeerd kan worden. Een overgeslagen controle komt terug als de situatie verandert.
 */
export interface VatCheck {
  /** stabiel binnen een periode, bv. "bank-open" */
  key: string;
  blocking: boolean;
  title: string;
  detail: string;
  count: number;
  /** verandert als de onderliggende situatie verandert */
  fingerprint: string;
  skipped: boolean;
  skipReason: string | null;
  /** scherm om het op te lossen */
  screen: 'bank' | 'aankopen' | 'werk' | 'expert' | 'belasting' | 'instellingen';
  /** het gaat om het saldo van deze rekening: "Oplossen" toont de boekingen die erop staan */
  account?: { rgs: string; upTo?: IsoDate };
  /** oplossen met één knop in plaats van naar een scherm te gaan */
  action?: { id: 'auto-prive'; label: string };
  /** om welke betalingen, aankopen of facturen het gaat, zodat je ze kunt openen */
  items?: CheckItem[];
}

export interface CheckItem {
  kind: 'bank' | 'aankoop' | 'document' | 'factuur';
  id: number;
  date: IsoDate | null;
  label: string;
  amount: Cents | null;
  /** bv. de omschrijving van de betaling ("FACTUUR F0000.2607.0000.1394"): helpt de goede bon te vinden */
  hint?: string | null;
}

/** Kosten vanaf dit bedrag (incl. btw) horen een bewijsstuk te hebben. */
export const EVIDENCE_THRESHOLD: Cents = 10000;
/** Verschil met het vorige tijdvak dat we melden (signaal, geen blokkade). */
export const BIG_CHANGE_MIN: Cents = 50000;

/**
 * ICP-opgaaf voor goederen: alleen per kwartaal als de leveringen in dat kwartaal én in elk van de vier
 * kwartalen ervoor niet boven dit bedrag kwamen (ICP-toelichting Belastingdienst; geldt niet voor diensten).
 * Precies € 50.000 is dus nog geen overschrijding.
 */
export const ICP_MONTHLY_GOODS_LIMIT: Cents = 5000000;
/**
 * KOR: de omzet in een kalenderjaar mag niet boven € 20.000 komen; zodra dat wel gebeurt, vervalt de regeling
 * per direct en is ook die laatste levering belast (belastingdienst.nl, voorwaarden en afmelden KOR, geraadpleegd 2026-10-04).
 */
export const KOR_TURNOVER_LIMIT: Cents = 2000000;
/** Vanaf dit deel van de grens waarschuwen we dat de KOR bijna vervalt. */
export const KOR_WARN_FROM: Cents = 1600000;
const KOR_TURNOVER_ACCOUNTS = [ACCOUNTS.omzetHoog, ACCOUNTS.omzetLaag, ACCOUNTS.omzetNul, ACCOUNTS.omzetVerlegd, ACCOUNTS.omzetVrijgesteld, ACCOUNTS.omzetExport, ACCOUNTS.omzetIcp];
/** Een afwijking tussen btw en omzet tot dit bedrag is afronding, geen fout. */
export const RATE_TOLERANCE: Cents = 100;
/**
 * Herziening van de btw-aftrek op investeringsdiensten (grote verbouwings- en onderhoudsdiensten aan een pand): vanaf een
 * vergoeding van € 30.000, voor diensten die vanaf 1 januari 2026 in gebruik zijn genomen (art. 13 lid 1 onder c
 * Uitvoeringsbeschikking omzetbelasting 1968, toestand 2026-01-01; geen overgangsrecht voor oudere diensten).
 */
export const HERZIENING_DIENST_MIN: Cents = 3000000;
export const HERZIENING_DIENST_VANAF = 2026;

/** Per kwartaal telt wanneer er geleverd is (de factuurdatum), niet in welke aangifte een late correctie terechtkomt. */
function icpGoodsBetween(db: Db, from: IsoDate, to: IsoDate): Cents {
  const r = db
    .prepare(
      `SELECT COALESCE(SUM(l.credit - l.debit), 0) AS s FROM journal_lines l
       JOIN journal_entries e ON e.id = l.journal_entry_id JOIN chart_of_accounts a ON a.id = l.account_id
       WHERE a.rgs_code = ? AND e.entry_date BETWEEN ? AND ? AND e.source NOT IN ('btw', 'opening')`,
    )
    .get(ACCOUNTS.omzetIcp, from, to) as { s: number };
  return r.s;
}

/** Het kwartaal waarin `periodEnd` valt en de vier ervoor, met de ICP-goederen per kwartaal (nieuwste eerst). */
export function icpGoodsByQuarter(db: Db, periodEnd: IsoDate): { period: Period; amount: Cents }[] {
  const out: { period: Period; amount: Cents }[] = [];
  let q = periodFor(periodEnd, 'kwartaal');
  for (let i = 0; i < 5; i++) {
    // het lopende kwartaal alleen tot het einde van de periode die je aangeeft
    out.push({ period: q, amount: icpGoodsBetween(db, q.start, i === 0 && periodEnd < q.end ? periodEnd : q.end) });
    q = periodFor(addDays(q.start, -1), 'kwartaal');
  }
  return out;
}

/** Verkoopboekingen waarvan de btw niet past bij het tarief van de omzetrekening (21% of 9%). */
export function rateMismatches(db: Db, start: IsoDate, end: IsoDate): { entryId: number; date: IsoDate; description: string; pct: number; base: Cents; vat: Cents; expected: Cents }[] {
  const out: ReturnType<typeof rateMismatches> = [];
  for (const [pct, revenue, vatAccount] of [
    [21, ACCOUNTS.omzetHoog, ACCOUNTS.btwAfdragenHoog],
    [9, ACCOUNTS.omzetLaag, ACCOUNTS.btwAfdragenLaag],
  ] as const) {
    const rows = db
      .prepare(
        `SELECT e.id AS entryId, e.entry_date AS date, e.description,
           SUM(CASE WHEN a.rgs_code = ? THEN l.credit - l.debit ELSE 0 END) AS base,
           SUM(CASE WHEN a.rgs_code = ? THEN l.credit - l.debit ELSE 0 END) AS vat
         FROM journal_lines l JOIN journal_entries e ON e.id = l.journal_entry_id JOIN chart_of_accounts a ON a.id = l.account_id
         WHERE a.rgs_code IN (?, ?) AND COALESCE(e.vat_date, e.entry_date) BETWEEN ? AND ? AND e.source NOT IN ('btw', 'opening')
           -- een teruggedraaide verkoop en zijn tegenboeking heffen elkaar op: geen van beide melden
           AND e.reverses_entry_id IS NULL AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reverses_entry_id = e.id)
         GROUP BY e.id HAVING base <> 0 OR vat <> 0 ORDER BY e.entry_date, e.id`,
      )
      .all(revenue, vatAccount, revenue, vatAccount, start, end) as { entryId: number; date: IsoDate; description: string; base: number; vat: number }[];
    for (const r of rows) {
      const expected = Math.round((r.base * pct) / 100);
      if (Math.abs(r.vat - expected) > RATE_TOLERANCE) out.push({ ...r, pct, expected });
    }
  }
  return out;
}

/**
 * Rekeningen voor spullen (geen diensten): materiaal, gereedschap, kantoorartikelen, werkkleding en bedrijfsmiddelen.
 * Software, abonnementen en advies vallen erbuiten; dat zijn diensten, en die horen wel in 4a.
 */
const GOODS_ACCOUNTS = [ACCOUNTS.inkoopMaterialen, 'WBedAlkGer', 'WBedKanKan', 'WBedAlkWkl'];

/** Aankopen in het tijdvak met spullen van buiten de EU, geboekt als verlegd in 4a (code 'buiten-eu'). */
export function outsideEuGoods(db: Db, start: IsoDate, end: IsoDate): { id: number; date: IsoDate; label: string; amount: Cents }[] {
  return db
    .prepare(
      `SELECT p.id, p.invoice_date AS date, COALESCE(r.name, p.description) AS label, SUM(l.net_amount) AS amount
       FROM purchase_invoices p JOIN purchase_invoice_lines l ON l.purchase_invoice_id = p.id
       JOIN chart_of_accounts a ON a.id = l.account_id LEFT JOIN relations r ON r.id = p.relation_id
       WHERE l.vat_code = 'buiten-eu' AND (a.category = 'activa' OR a.rgs_code IN (${GOODS_ACCOUNTS.map(() => '?').join(', ')}))
         AND p.invoice_date BETWEEN ? AND ?
       GROUP BY p.id ORDER BY p.invoice_date, p.id`,
    )
    .all(...GOODS_ACCOUNTS, start, end) as { id: number; date: IsoDate; label: string; amount: Cents }[];
}

export function skipKey(periodKey: string, checkKey: string): string {
  return `vat-check:${periodKey}:${checkKey}`;
}

export function runVatChecks(
  db: Db,
  ledger: Ledger,
  period: Period,
  payable: { current: Cents; previous: Cents | null },
  /** alleen in de laatste aangifte van het jaar */
  car: { year: number; due: CarPrivateUse; booked: Cents } | null = null,
  /** alleen in de laatste aangifte van het jaar: omzet volgens alle aangiftes tegenover de omzet in het grootboek */
  turnover: { year: number; aangifte: Cents; grootboek: Cents; jaarovergang: Cents; correcties: Cents } | null = null,
): VatCheck[] {
  const found: Omit<VatCheck, 'skipped' | 'skipReason'>[] = [];
  const { start, end } = period;

  const bank = db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS s FROM bank_transactions WHERE status = 'nieuw' AND transaction_date BETWEEN ? AND ?`).get(start, end) as { n: number; s: number };
  if (bank.n > 0) {
    const items = (db.prepare(`SELECT id, transaction_date AS date, COALESCE(counter_name, description) AS label, amount FROM bank_transactions WHERE status = 'nieuw' AND transaction_date BETWEEN ? AND ? ORDER BY transaction_date LIMIT 50`).all(start, end) as Omit<CheckItem, 'kind'>[]).map((i) => ({ ...i, kind: 'bank' as const }));
    found.push({ key: 'bank-open', blocking: true, title: `${bank.n} betalingen moet je nog uitzoeken`, detail: 'Verwerk ze eerst, anders mis je mogelijk btw die je terug kunt krijgen.', count: bank.n, fingerprint: JSON.stringify(db.prepare(`SELECT id, amount FROM bank_transactions WHERE status = 'nieuw' AND transaction_date BETWEEN ? AND ? ORDER BY id`).all(start, end)), screen: 'bank', items });
  }

  const noEvidencePurchases = db
    .prepare(
      `SELECT p.id, p.total, p.invoice_date AS date, COALESCE(r.name, p.description) AS label FROM purchase_invoices p LEFT JOIN relations r ON r.id = p.relation_id
       WHERE p.invoice_date BETWEEN ? AND ? AND p.total >= ? AND p.attachment_path IS NULL AND p.document_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM document_links k WHERE k.purchase_invoice_id = p.id)`,
    )
    .all(start, end, EVIDENCE_THRESHOLD) as { id: number; total: number; date: IsoDate; label: string }[];
  const noEvidenceBank = db
    .prepare(
      `SELECT b.id, b.amount, b.transaction_date AS date, COALESCE(b.counter_name, b.description) AS label, b.description AS hint FROM bank_transactions b
       WHERE b.status = 'gematcht' AND b.matched_invoice_id IS NULL AND b.matched_purchase_invoice_id IS NULL
         AND b.amount <= ? AND b.transaction_date BETWEEN ? AND ?
         AND EXISTS (SELECT 1 FROM journal_lines l JOIN chart_of_accounts a ON a.id = l.account_id
                     WHERE l.journal_entry_id = b.matched_journal_entry_id AND a.category = 'kosten')
         AND NOT EXISTS (SELECT 1 FROM document_links k WHERE k.bank_transaction_id = b.id)`,
    )
    .all(-EVIDENCE_THRESHOLD, start, end) as { id: number; amount: number; date: IsoDate; label: string; hint: string | null }[];
  const missing = noEvidencePurchases.length + noEvidenceBank.length;
  if (missing > 0) {
    found.push({
      key: 'bewijs',
      blocking: true,
      title: `${missing} ${missing === 1 ? 'uitgave' : 'uitgaven'} vanaf ${formatEuro(EVIDENCE_THRESHOLD)} zonder bonnetje of factuur`,
      detail: 'Zonder bon of factuur kan de Belastingdienst de btw terugvragen. Voeg een foto of PDF toe, of sla over als je het echt niet hebt.',
      count: missing,
      fingerprint: [...noEvidencePurchases.map((p) => `p${p.id}`), ...noEvidenceBank.map((b) => `b${b.id}`)].join(','),
      screen: 'aankopen',
      items: [
        ...noEvidencePurchases.map((p) => ({ kind: 'aankoop' as const, id: p.id, date: p.date, label: p.label, amount: -p.total })),
        ...noEvidenceBank.map((b) => ({ kind: 'bank' as const, id: b.id, date: b.date, label: b.label, amount: b.amount, hint: b.hint && b.hint !== b.label ? b.hint : null })),
      ],
    });
  }

  const dupDocs = db
    .prepare(
      `SELECT id, json_extract(result, '$.invoiceDate.value') AS date, COALESCE(json_extract(result, '$.supplier.value'), original_name) AS label, json_extract(result, '$.total.value') AS total
       FROM documents WHERE status = 'controle' AND issues LIKE '%"field":"duplicate"%' AND json_extract(result, '$.invoiceDate.value') BETWEEN ? AND ?`,
    )
    .all(start, end) as { id: number; date: IsoDate; label: string; total: number | null }[];
  // twee aankopen die dezelfde lijken, en een aankoop waarvan de betaling ook los op de bank geboekt is (#221)
  const doubles = new BankPurchaseMatcher(db).doubles(start, end);
  const dups = dupDocs.length + doubles.purchases.length + doubles.bank.length;
  if (dups > 0) {
    const supplier = (p: PurchaseProbe) => purchaseSupplierName(p) ?? 'Aankoop';
    found.push({
      key: 'dubbel',
      blocking: true,
      title: `${dups} mogelijk dubbele ${dups === 1 ? 'aankoop' : 'aankopen'}`,
      detail:
        'Zelfde leverancier en bedrag rond dezelfde datum, of een betaling die ook los als kosten of op "weet ik nog niet" staat. Controleer of je kosten en btw niet twee keer telt.' +
        (doubles.bank.length > 0 ? ' Op Vandaag staat bij zo\'n betaling de vraag "staat deze aankoop dubbel?"; daar kies je ja of nee.' : ''),
      count: dups,
      fingerprint: [...dupDocs.map((d) => `d${d.id}`), ...doubles.purchases.map((p) => `p${p.a.id}-${p.b.id}`), ...doubles.bank.map((x) => `b${x.transaction.id}-p${x.purchase.id}`)].join(','),
      screen: 'aankopen',
      items: [
        ...dupDocs.map((d) => ({ kind: 'document' as const, id: d.id, date: d.date, label: `Bon ${d.label}`, amount: d.total === null ? null : -d.total })),
        ...doubles.purchases.flatMap(({ a, b }) => [a, b].map((p) => ({ kind: 'aankoop' as const, id: p.id, date: p.invoice_date, label: `${supplier(p)} (mogelijk dubbel)`, amount: -p.total }))),
        ...doubles.bank.flatMap(({ purchase: p, transaction: t }) => [
          { kind: 'bank' as const, id: t.id, date: t.transaction_date, label: `${t.counter_name ?? t.description} (betaling, los geboekt)`, amount: t.amount },
          { kind: 'aankoop' as const, id: p.id, date: p.invoice_date, label: `${supplier(p)} (mogelijk dezelfde betaling)`, amount: -p.total },
        ]),
      ],
    });
  }

  const assetCredits = new AssetService(db, ledger).pendingCredits().filter(c => c.date <= end);
  if (assetCredits.length) found.push({ key: 'investering-credit', blocking: true, title: `${assetCredits.length} creditnota's moeten nog aan een investering worden gekoppeld`, detail: 'Kies bij Belasting → Voor je aangifte → Investeringen het bedrijfsmiddel. De kostprijs, afschrijving en investeringsaftrek kunnen anders afwijken van je boekhouding.', count: assetCredits.length, fingerprint: JSON.stringify(assetCredits.map(c => [c.lineId, c.amount])), screen: 'belasting' });

  const reverseNoVat = db
    .prepare(
      `SELECT DISTINCT i.id, i.number, i.invoice_date AS date, r.name AS relation FROM invoices i JOIN relations r ON r.id = i.relation_id
       WHERE i.status <> 'concept' AND i.invoice_date BETWEEN ? AND ? AND TRIM(COALESCE(r.vat_number, '')) = ''
         AND EXISTS (SELECT 1 FROM invoice_lines l WHERE l.invoice_id = i.id AND l.vat_code IN ('verlegd', 'icp', 'icp-dienst'))`,
    )
    .all(start, end) as { id: number; number: string | null; date: IsoDate; relation: string }[];
  if (reverseNoVat.length > 0) {
    found.push({
      key: 'verlegd-btwnummer',
      blocking: true,
      title: `${reverseNoVat.length} ${reverseNoVat.length === 1 ? 'factuur' : 'facturen'} met btw verlegd zonder btw-nummer van de klant`,
      detail: `Btw verlegd betekent: jij rekent geen btw, je klant (een bedrijf) regelt die zelf. Daarom moet zijn btw-nummer op de factuur staan (${reverseNoVat.map((i) => i.number ?? '?').join(', ')}). Vul het in bij de klant.`,
      count: reverseNoVat.length,
      fingerprint: reverseNoVat.map((i) => i.id).join(','),
      screen: 'werk',
      items: reverseNoVat.map((i) => ({ kind: 'factuur' as const, id: i.id, date: i.date, label: `Factuur ${i.number ?? '?'} · ${i.relation}`, amount: null })),
    });
  }

  const kas = ledger.balance(ACCOUNTS.kas);
  if (kas < 0) {
    found.push({ key: 'kas-negatief', blocking: true, title: `Je contante geld staat op ${formatEuro(kas)}`, detail: 'Je hebt meer contant uitgegeven dan er binnenkwam. Waarschijnlijk mist er contant ontvangen geld, of geld dat je van de bank opnam.', count: 1, fingerprint: String(kas), screen: 'aankopen', account: { rgs: ACCOUNTS.kas } });
  }

  const questionItems = accountOpenItems(db, ACCOUNTS.vraagposten, end);
  if (questionItems.length > 0) {
    const gross = questionItems.reduce((s, i) => s + Math.abs(i.net), 0);
    found.push({ key: 'vraagposten', blocking: true, title: `${questionItems.length} boekingen (${formatEuro(gross)}) staan nog bij "weet ik nog niet"`, detail: 'Zoek elke betaling of bon uit. Ontvangsten en uitgaven die elkaar opheffen blijven afzonderlijk zichtbaar; er kan btw in zitten.', count: questionItems.length, fingerprint: JSON.stringify(questionItems.map(i => [i.id, i.net])), screen: 'bank', account: { rgs: ACCOUNTS.vraagposten, upTo: end } });
  }

  // Geld "onderweg" tussen eigen rekeningen of van een betaalprovider: dan mist er meestal een afschrift
  const onderweg = ledger.balance(ACCOUNTS.kruisposten, { to: end });
  if (onderweg !== 0) {
    found.push({
      key: 'onderweg',
      blocking: false,
      title: `${formatEuro(Math.abs(onderweg))} staat nog "onderweg" tussen je eigen rekeningen`,
      detail: 'Er is geld overgemaakt tussen je eigen rekeningen, maar de andere kant staat er nog niet in. Lees het afschrift van die andere rekening in. Kwam het pas na deze periode binnen? Dan klopt het. Ging het naar een potje zonder eigen rekeningnummer (zoals een Knab-potje)? Voeg het potje toe bij Bank → Rekening toevoegen (rekeningnummer leeg laten), maak de betaling ongedaan en kies "Naar potje".',
      count: 1,
      fingerprint: String(onderweg),
      screen: 'bank',
      account: { rgs: ACCOUNTS.kruisposten, upTo: end },
    });
  }
  const psp = ledger.balance(ACCOUNTS.tussenrekeningPsp, { to: end });
  if (psp !== 0) {
    found.push({
      key: 'psp',
      blocking: false,
      title: `${formatEuro(Math.abs(psp))} van je betaalprovider is nog niet op je bank binnen`,
      detail: 'Betalingen via bijvoorbeeld Mollie of Stripe horen na een paar dagen op je bankrekening te staan. Lees je nieuwste bankafschrift in. Kwam de uitbetaling pas na deze periode? Dan klopt het.',
      count: 1,
      fingerprint: String(psp),
      screen: 'bank',
      account: { rgs: ACCOUNTS.tussenrekeningPsp, upTo: end },
    });
  }
  // Een spaarrekening of potje kan niet negatief staan (de eerste, gewone rekening mag wel rood staan)
  const extra = db.prepare('SELECT b.id, b.name, a.rgs_code FROM bank_accounts b JOIN chart_of_accounts a ON a.id = b.account_id ORDER BY b.id').all() as { id: number; name: string; rgs_code: string }[];
  for (const acc of extra.slice(1)) {
    const saldo = ledger.balance(acc.rgs_code, { to: end });
    if (saldo < 0) {
      found.push({
        key: `rekening-negatief-${acc.id}`,
        blocking: false,
        title: `Je rekening ${acc.name} staat op ${formatEuro(saldo)}`,
        detail: 'Een spaarrekening of potje kan niet negatief staan. Waarschijnlijk mist er een afschrift van die rekening, of het beginsaldo (Bank → Rekeningen → Beginsaldo).',
        count: 1,
        fingerprint: String(saldo),
        screen: 'bank',
        account: { rgs: acc.rgs_code, upTo: end },
      });
    }
  }

  // Buitenlandse klanten: btw-keuze op de factuur
  const invoices = db
    .prepare(
      `SELECT i.id, i.number, r.name, r.country, r.vat_number, GROUP_CONCAT(DISTINCT l.vat_code) AS codes
       FROM invoices i JOIN relations r ON r.id = i.relation_id JOIN invoice_lines l ON l.invoice_id = i.id
       WHERE i.number IS NOT NULL AND i.invoice_date BETWEEN ? AND ? AND UPPER(COALESCE(r.country, 'NL')) <> 'NL'
       GROUP BY i.id ORDER BY i.number`,
    )
    .all(start, end) as { id: number; number: string; name: string; country: string; vat_number: string | null; codes: string }[];
  const euBusinessWithVat = invoices.filter((i) => {
    const c = countryCode(i.country);
    // Noord-Ierland (XI) is alleen voor goederen een EU-land (#317): ook daar is Nederlandse btw bij een bedrijf meestal fout.
    return c && isEuForGoods(c) && i.vat_number && i.codes.split(',').some((x) => x === 'hoog' || x === 'laag');
  });
  const northernIreland = euBusinessWithVat.filter((i) => countryCode(i.country) === 'XI');
  const onlyNorthernIreland = northernIreland.length > 0 && northernIreland.length === euBusinessWithVat.length;
  if (euBusinessWithVat.length > 0) {
    const first = euBusinessWithVat[0]!;
    found.push({
      key: 'eu-bedrijf-met-btw',
      blocking: false,
      title: `${euBusinessWithVat.length === 1 ? `Factuur ${first.number}` : `${euBusinessWithVat.length} facturen`} aan een bedrijf in een ander EU-land met Nederlandse btw`,
      detail: onlyNorthernIreland
        ? `Noord-Ierland (zoals ${first.name}) geldt alleen voor goederen als EU-land. Lever je spullen aan een bedrijf daar, kies dan "Goederen aan een bedrijf in een ander EU-land" (rubriek 3b en opgaaf ICP). Is het een dienst, kies dan "Klant buiten de EU". Alleen bij werk aan een gebouw of grond in Nederland reken je Nederlandse btw. Klopt het niet? Maak een creditfactuur en een nieuwe factuur. Twijfel je? Vraag je boekhouder.`
        : `Bij een bedrijf in een ander EU-land (zoals ${first.name}) verleg je de btw meestal: kies "Dienst aan een bedrijf in een ander EU-land" (of "Goederen …" als je spullen levert). Alleen bij werk aan een gebouw of grond in Nederland reken je Nederlandse btw. Klopt het niet? Maak een creditfactuur en een nieuwe factuur. Twijfel je? Vraag je boekhouder.${northernIreland.length > 0 ? ` Let op: voor een klant in Noord-Ierland (${northernIreland[0]!.name}) geldt dat alleen voor goederen; een dienst daar kies je als "Klant buiten de EU".` : ''}`,
      count: euBusinessWithVat.length,
      fingerprint: euBusinessWithVat.map((i) => i.id).join(','),
      screen: 'werk',
    });
  }
  // Particulieren in andere EU-landen. De drempel van € 10.000 geldt alleen voor afstandsverkopen van
  // goederen en voor digitale diensten (telecom, omroep, elektronisch). Voor andere diensten hangt de
  // plaats van heffing af van het soort dienst (bv. werk aan een gebouw: altijd in dat land). De app
  // kent het soort prestatie niet, dus: waarschuwen dat het gecontroleerd moet worden.
  const year = end.slice(0, 4);
  // Noord-Ierland telt mee in dezelfde drempel van € 10.000 als de EU-landen (afstandsverkoop van goederen; bevestigd door de accountant, HMRC VATNIEU3720)
  const B2C_COUNTRIES = [...[...EU_COUNTRIES].filter((c) => c !== 'NL'), 'XI'];
  const consumerTurnover = (from: string, to: string) => (
    db
      .prepare(
        `SELECT COALESCE(SUM(l.credit - l.debit), 0) AS s FROM journal_lines l
         JOIN journal_entries e ON e.id = l.journal_entry_id
         JOIN chart_of_accounts a ON a.id = l.account_id
         JOIN relations r ON r.id = l.relation_id
         WHERE a.rgs_code IN (?, ?) AND e.entry_date BETWEEN ? AND ? AND e.source = 'factuur'
           AND UPPER(COALESCE(r.country, 'NL')) IN (${B2C_COUNTRIES.map(() => '?').join(',')})
           AND COALESCE(r.vat_number, '') = ''`,
      )
      .get(ACCOUNTS.omzetHoog, ACCOUNTS.omzetLaag, from, to, ...B2C_COUNTRIES) as { s: number }
  ).s;
  const euConsumers = consumerTurnover(`${year}-01-01`, end);
  const previousYear = String(Number(year) - 1);
  const previousConsumers = consumerTurnover(`${previousYear}-01-01`, `${previousYear}-12-31`);
  if (euConsumers > 0) {
    const above = euConsumers > EU_B2C_THRESHOLD || previousConsumers > EU_B2C_THRESHOLD;
    const ossChoice = end >= '2027-01-01' && !above
      ? ' Gebruik je voor deze verkopen de Unieregeling (OSS), dan geldt je keuze voor btw van het land van de klant minstens twee kalenderjaren en zolang je die regeling gebruikt.'
      : '';
    found.push({
      key: above ? 'oss-drempel' : 'eu-particulier',
      blocking: false,
      title: above ? `Meer dan ${formatEuro(EU_B2C_THRESHOLD)} verkocht aan particulieren in andere EU-landen` : 'Verkocht aan particulieren in andere EU-landen: controleer de btw',
      detail: `Dit jaar ${formatEuro(euConsumers)} met Nederlandse btw; vorig jaar ${formatEuro(previousConsumers)}. ${
        above
          ? `Stuur je spullen op of lever je digitale diensten, dan reken je boven ${formatEuro(EU_B2C_THRESHOLD)} in het lopende of vorige kalenderjaar de btw van het land van de klant (via de "OSS-regeling").`
          : `Voor spullen die je opstuurt en digitale diensten mag dat tot ${formatEuro(EU_B2C_THRESHOLD)} in zowel het lopende als het vorige kalenderjaar.`
      }${ossChoice} Klanten in Noord-Ierland tellen voor spullen mee in dezelfde grens (daar gaat het dan om Britse btw, ook via de OSS-regeling). Voor andere diensten hangt het af van wat je doet: werk aan een huis of gebouw in dat land is bijvoorbeeld altijd belast in dat land. Dat regelt de app niet: laat je boekhouder controleren welke btw geldt.`,
      count: 1,
      fingerprint: `${year}:${above ? 'boven' : 'onder'}`,
      screen: 'belasting',
    });
  }

  if (car && car.due.state === 'onbekend') {
    found.push({
      key: 'auto-prive',
      blocking: true,
      title: 'Vul de btw-gegevens voor privégebruik van je auto aan',
      detail: 'Dan betaal je misschien in deze laatste aangifte van het jaar btw over dat privégebruik. Vul de aanschaf-btw en afgetrokken btw op autokosten in bij Instellingen → Btw en belasting in of je privé rijdt, of je btw hebt teruggekregen op de auto of de kosten, hoe je het privégebruik berekent, wat de cataloguswaarde is en sinds wanneer je hem gebruikt.',
      count: 1,
      fingerprint: `onbekend:${car.year}`,
      screen: 'instellingen',
    });
  } else if (car && car.due.state === 'werkelijk') {
    found.push({
      key: 'auto-prive',
      blocking: false,
      title: 'Btw over privégebruik van je auto: laat je boekhouder het bedrag uitrekenen',
      detail: 'Je rekent met je werkelijke privégebruik (rittenadministratie). Dat bedrag rekent de app niet uit: laat je boekhouder het berekenen en boek het in vak 1d van deze aangifte.',
      count: 1,
      fingerprint: `werkelijk:${car.year}`,
      screen: 'belasting',
    });
  } else if (car && car.due.state === 'bekend' && car.due.amount !== car.booked) {
    const { amount, pct, catalogValue, months } = car.due;
    found.push({
      key: 'auto-prive',
      blocking: true,
      title: `Btw over privégebruik van je auto: ${formatEuro(amount)}`,
      detail:
        `Je rijdt ook privé in je auto van de zaak. Daarover betaal je één keer per jaar btw: ${(pct * 100).toLocaleString('nl-NL')}% van de cataloguswaarde (${formatEuro(catalogValue)}). ` +
        `${months < 12 ? `Je gebruikt de auto pas sinds dit jaar, dus over ${months} ${months === 1 ? 'maand' : 'maanden'}. ` : ''}De correctie is begrensd op de afgetrokken autokosten-btw, plus waar van toepassing een vijfde van de aanschaf-btw. Dit komt in vak 1d van deze aangifte.`,
      count: 1,
      fingerprint: `${car.year}:${amount}:${car.booked}`,
      screen: 'belasting',
      action: { id: 'auto-prive', label: car.booked ? 'Bedrag bijwerken' : 'Neem op in deze aangifte' },
    });
  }

  // ICP-goederen boven € 50.000 per kwartaal: de opgaaf moet dan per maand
  const quarters = icpGoodsByQuarter(db, end);
  const overLimit = quarters.filter((q) => q.amount > ICP_MONTHLY_GOODS_LIMIT);
  if (quarters[0]!.amount !== 0 && overLimit.length > 0) {
    const months: string[] = [];
    for (let m = quarters[0]!.period.start; m <= end; m = addDays(periodFor(m, 'maand').end, 1)) {
      const mp = periodFor(m, 'maand');
      months.push(`${mp.label}: ${formatEuro(icpGoodsBetween(db, mp.start, mp.end))}`);
    }
    found.push({
      key: 'icp-maandelijks',
      blocking: false,
      title: `Je ICP-opgaaf voor goederen moet per maand, niet per kwartaal`,
      detail:
        `Je leverde in ${overLimit.map((q) => `${q.period.label} (${formatEuro(q.amount)})`).join(' en ')} meer dan ${formatEuro(ICP_MONTHLY_GOODS_LIMIT)} aan goederen aan bedrijven in andere EU-landen. ` +
        `Dan doe je de opgaaf intracommunautaire prestaties (ICP) voor goederen per maand, binnen een maand na afloop van elk tijdvak. De kwartaalgrens geldt voor het lopende kwartaal en de vier kwartalen ervoor. Bij overschrijding in de eerste maand geef je elke maand op; in de tweede maand de eerste twee maanden samen en daarna maandelijks; in de derde maand nog dat kwartaal en daarna maandelijks. Voor diensten blijft per kwartaal genoeg. ` +
        `Goederen per maand: ${months.join('; ')}. Het overzicht per maand zie je bij ICP met de periode van die maand.`,
      count: 1,
      fingerprint: quarters.map((q) => `${q.period.key}:${q.amount}`).join(','),
      screen: 'belasting',
    });
  }

  // Past de btw bij het tarief? Een verkeerde btw-code of een handmatig btw-bedrag valt zo op.
  const wrongRate = rateMismatches(db, start, end);
  if (wrongRate.length > 0) {
    const sample = wrongRate.slice(0, 5).map((r) => `${r.description || `boeking ${r.entryId}`}: btw ${formatEuro(r.vat)}, bij ${r.pct}% over ${formatEuro(r.base)} verwacht je ${formatEuro(r.expected)}`);
    found.push({
      key: 'tarief-plausibel',
      blocking: false,
      title: `${wrongRate.length} ${wrongRate.length === 1 ? 'verkoop' : 'verkopen'} waarvan de btw niet bij het tarief past`,
      detail: `Op omzet tegen 21% of 9% hoort ongeveer dat percentage aan btw te staan. ${sample.join('; ')}${wrongRate.length > sample.length ? '; …' : ''}. Waarschijnlijk is een verkeerde btw-keuze of een verkeerd btw-bedrag ingevuld. Klopt het wel (bijvoorbeeld een gemengde boeking)? Sla deze controle dan over.`,
      count: wrongRate.length,
      fingerprint: wrongRate.map((r) => `${r.entryId}:${r.base}:${r.vat}`).join(','),
      screen: 'expert',
    });
  }

  // KOR: omzet dit jaar tegenover de grens van € 20.000. Meetellen (belastingdienst.nl): omzet tegen 21%, 9% en 0%
  // (uitvoer, leveringen naar andere EU-landen), nationale verlegging en wat onder de KOR valt. Niet: diensten die
  // elders belast zijn (EU-diensten aan bedrijven, klanten buiten de EU), privégebruik en verkoop van bedrijfsmiddelen.
  if (korActive(db)) {
    const turnover = (
      db
        .prepare(
          `SELECT COALESCE(SUM(l.credit - l.debit), 0) AS s FROM journal_lines l
           JOIN journal_entries e ON e.id = l.journal_entry_id JOIN chart_of_accounts a ON a.id = l.account_id
           WHERE a.rgs_code IN (${KOR_TURNOVER_ACCOUNTS.map(() => '?').join(',')}) AND e.entry_date BETWEEN ? AND ?`,
        )
        .get(...KOR_TURNOVER_ACCOUNTS, `${end.slice(0, 4)}-01-01`, end) as { s: number }
    ).s;
    if (turnover > KOR_TURNOVER_LIMIT) {
      found.push({
        key: 'kor-grens',
        blocking: false,
        title: `Je omzet is dit jaar boven de ${formatEuro(KOR_TURNOVER_LIMIT)} van de KOR gekomen`,
        detail: `Je omzet in ${end.slice(0, 4)} is ${formatEuro(turnover)}. Zodra de omzet boven de ${formatEuro(KOR_TURNOVER_LIMIT)} komt, mag je de kleineondernemersregeling niet meer gebruiken: je meldt je direct af bij de Belastingdienst, rekent vanaf dat moment btw en de levering die over de grens ging is ook belast. Dat betekent ook btw-aangifte doen. Vraag je boekhouder wat voor jou de beste volgende stap is.`,
        count: 1,
        fingerprint: `${end.slice(0, 4)}:boven`,
        screen: 'belasting',
      });
    } else if (turnover >= KOR_WARN_FROM) {
      found.push({
        key: 'kor-grens',
        blocking: false,
        title: `Je zit bijna aan de omzetgrens van de KOR (${formatEuro(turnover)} van ${formatEuro(KOR_TURNOVER_LIMIT)})`,
        detail: `Boven de ${formatEuro(KOR_TURNOVER_LIMIT)} omzet in een kalenderjaar vervalt de kleineondernemersregeling per direct en moet je btw rekenen, ook over de factuur waarmee je over de grens gaat. Plan dat vooruit: bij nieuwe opdrachten of voorschotten kun je daar al rekening mee houden.`,
        count: 1,
        fingerprint: `${end.slice(0, 4)}:bijna`,
        screen: 'belasting',
      });
    }
  }

  // KOR en een EU-dienst: die valt buiten de Nederlandse KOR (belast in het land van de klant, btw verlegd naar de klant).
  // De opgaaf ICP hoeft een KOR-ondernemer niet te doen: art. 37a lid 1 Wet OB 1968 zondert "die bedoeld in artikel 25a,
  // eerste lid" uit (wetten.overheid.nl BWBR0002629, toestand 2026-01-01, geraadpleegd 2026-10-30). Over een dienst die in
  // het land van de klant belast is, geef je in Nederland geen btw aan. De melding zet de gebruiker niet aan het werk met
  // een aangifte die niet hoeft, maar vraagt wel om de factuureisen en een controle door de boekhouder.
  if (korActive(db)) {
    const eu = db
      .prepare(
        `SELECT DISTINCT i.id, i.number FROM invoices i JOIN invoice_lines l ON l.invoice_id = i.id
         WHERE i.status <> 'concept' AND i.number IS NOT NULL AND l.vat_code = 'icp-dienst' AND i.invoice_date BETWEEN ? AND ? ORDER BY i.id`,
      )
      .all(`${end.slice(0, 4)}-01-01`, end) as { id: number; number: string }[];
    if (eu.length > 0) {
      found.push({
        key: 'kor-eu-dienst',
        blocking: false,
        title: `${eu.length === 1 ? `Factuur ${eu[0]!.number}` : `${eu.length} facturen`} met een dienst aan een bedrijf in een ander EU-land: de KOR geldt daar niet voor`,
        detail: 'Een dienst die in het land van de klant belast is, valt buiten de Nederlandse KOR: je klant rekent de btw daar zelf af. Je factureert hem zonder btw, met "btw verlegd" en beide btw-nummers. Over deze dienst geef je in Nederland geen btw aan, en als KOR-ondernemer hoef je geen opgaaf intracommunautaire prestaties (ICP) te doen (artikel 37a Wet op de omzetbelasting zondert de KOR daarvan uit). De app maakt voor KOR-gebruikers geen btw-aangifte of ICP-overzicht. Laat je boekhouder bevestigen dat de dienst in het land van de klant belast is en dat je factuur klopt.',
        count: eu.length,
        fingerprint: `${end.slice(0, 4)}:${eu.map((e) => e.id).join(',')}`,
        screen: 'belasting',
      });
    }
  }

  // Spullen van buiten de EU in 4a. Bij invoer betaal je de btw normaal bij de Douane (vaak via de koerier) en trek je
  // die af als voorbelasting; alleen met een vergunning artikel 23 geef je hem aan in de aangifte (4a). Gewone invoer
  // óók in 4a geeft dubbele voorbelasting. Met de KOR geldt artikel 23 niet (art. 23 lid 5 Wet OB 1968).
  // (belastingdienst.nl, Aangifte doen als u goederen invoert vanuit landen buiten de EU, en wetten.overheid.nl
  // BWBR0002629 art. 23, toestand 2026-01-01; geraadpleegd 2026-10-30)
  const importGoods = outsideEuGoods(db, start, end);
  if (importGoods.length > 0) {
    const kor = korActive(db);
    found.push({
      key: 'invoer-4a',
      blocking: kor,
      title: `${importGoods.length === 1 ? `Spullen van ${importGoods[0]!.label}` : `${importGoods.length} aankopen van spullen`} van buiten de EU staan als "btw verlegd" in rubriek 4a`,
      detail: kor
        ? 'Met de KOR kun je geen btw bij invoer verleggen (de vergunning artikel 23 geldt dan niet). Je betaalt die btw bij de Douane of de koerier en krijgt hem niet terug. Zet deze aankopen op "Geen btw" (Aankopen → Indelen), of laat je boekhouder ernaar kijken. Ging het om een dienst, zoals software of een abonnement? Sla dit dan over.'
        : 'Spullen die van buiten de EU naar Nederland komen horen alleen in 4a als je een vergunning artikel 23 hebt. Zonder die vergunning betaal je de btw bij de Douane of de koerier (bv. DHL, UPS, PostNL). Die btw trek je af met het invoerdocument of de koeriersfactuur; staat de aankoop daarnaast ook in 4a, dan telt de btw dubbel. Zet de aankoop dan op "Geen btw" (Aankopen → Indelen). Heb je de vergunning, of ging het om een dienst? Sla dit dan over.',
      count: importGoods.length,
      fingerprint: importGoods.map((p) => `${p.id}:${p.amount}`).join(','),
      screen: 'aankopen',
      items: importGoods.map((p) => ({ kind: 'aankoop' as const, id: p.id, date: p.date, label: p.label, amount: -p.amount })),
    });
  }

  // Bijzondere investeringssituaties: de app signaleert en vraagt om beoordeling, en herberekent niets stilzwijgend.
  // 1. KOR met bedrijfsmiddelen waarop je btw aftrok: herziening per jaar over de herzieningsperiode van 5 jaar (jaar van ingebruikname + 4),
  //    een vijfde van de afgetrokken btw per jaar. Geen herziening als het totaal in dat jaar onder € 500 blijft en het goed in een eerder
  //    jaar in gebruik is genomen. (belastingdienst.nl, Moet ik mijn btw-aftrek herzien vanwege de KOR, 2026-10-04)
  //    Die 5 jaar gelden voor roerende zaken (art. 13 lid 3 Uitvoeringsbeschikking omzetbelasting 1968, toestand 2026-01-01). Voor
  //    onroerende zaken (pand, grond) is het het jaar van ingebruikname + 9, een tiende per jaar (art. 13 lid 2). De app kent geen
  //    onroerende bedrijfsmiddelen en rekent dat niet uit; de melding zegt het erbij. (wetten.overheid.nl BWBR0002634, 2026-10-21)
  if (korActive(db)) {
    const year = Number(end.slice(0, 4));
    const rows = db
      .prepare(
        `SELECT s.id, s.name, COALESCE(s.in_use_on, s.acquired_on) AS date, s.cost, l.debit AS lineDebit,
           (SELECT COALESCE(SUM(x.debit - x.credit), 0) FROM journal_lines x JOIN chart_of_accounts xa ON xa.id = x.account_id WHERE x.journal_entry_id = l.journal_entry_id AND xa.rgs_code = ?) AS vat,
           (SELECT COALESCE(SUM(x.debit), 0) FROM journal_lines x JOIN chart_of_accounts xa ON xa.id = x.account_id WHERE x.journal_entry_id = l.journal_entry_id AND xa.category IN ('kosten', 'activa')) AS base
         FROM assets s JOIN journal_lines l ON l.id = s.journal_line_id
         WHERE s.status = 'actief' AND CAST(substr(COALESCE(s.in_use_on, s.acquired_on), 1, 4) AS INTEGER) BETWEEN ? AND ? ORDER BY COALESCE(s.in_use_on, s.acquired_on)`,
      )
      .all(ACCOUNTS.btwVoorbelasting, year - 4, year) as { id: number; name: string; date: IsoDate; cost: Cents; lineDebit: Cents; vat: Cents; base: Cents }[];
    const assetsWithVat = rows.map((r) => ({ ...r, kind: 'activum' as const, deducted: r.base > 0 ? Math.round((r.vat * r.lineDebit) / r.base) : 0 })).filter((r) => r.deducted > 0);
    // Investeringsdiensten: grote verbouwings- en onderhoudsdiensten aan een pand (schilderwerk, isolatie, dakrenovatie) met een
    // vergoeding van ten minste € 30.000 worden sinds 1 januari 2026 net als roerende zaken herzien: de vier boekjaren na
    // ingebruikname, telkens een vijfde (art. 13 lid 1 onder c en lid 3 Uitvoeringsbeschikking omzetbelasting 1968, toestand
    // 2026-01-01; belastingdienst.nl "Nieuw vanaf 2026: Herziening btw-aftrek bij investeringsdiensten", geraadpleegd 2026-10-30).
    // De app kent geen apart kenmerk "werk aan een pand": elke kostenregel vanaf € 30.000 waarop btw is afgetrokken telt mee, met de
    // factuurdatum als ingebruikname, en de melding vraagt of het om werk aan een pand ging. Diensten van vóór 2026 vallen erbuiten.
    const serviceRows = year >= HERZIENING_DIENST_VANAF
      ? (db
          .prepare(
            `SELECT p.id, COALESCE(r.name, p.description) AS name, p.invoice_date AS date, l.debit AS lineDebit,
               (SELECT COALESCE(SUM(x.debit - x.credit), 0) FROM journal_lines x JOIN chart_of_accounts xa ON xa.id = x.account_id WHERE x.journal_entry_id = l.journal_entry_id AND xa.rgs_code = ?) AS vat,
               (SELECT COALESCE(SUM(x.debit), 0) FROM journal_lines x JOIN chart_of_accounts xa ON xa.id = x.account_id WHERE x.journal_entry_id = l.journal_entry_id AND xa.category IN ('kosten', 'activa')) AS base
             FROM purchase_invoices p JOIN journal_lines l ON l.journal_entry_id = p.journal_entry_id
             JOIN chart_of_accounts a ON a.id = l.account_id LEFT JOIN relations r ON r.id = p.relation_id
             WHERE a.category = 'kosten' AND l.debit >= ? AND p.is_opening = 0
               AND CAST(substr(p.invoice_date, 1, 4) AS INTEGER) BETWEEN ? AND ? ORDER BY p.invoice_date, p.id`,
          )
          .all(ACCOUNTS.btwVoorbelasting, HERZIENING_DIENST_MIN, Math.max(year - 4, HERZIENING_DIENST_VANAF), year) as { id: number; name: string; date: IsoDate; lineDebit: Cents; vat: Cents; base: Cents }[])
      : [];
    const servicesWithVat = serviceRows.map((r) => ({ ...r, kind: 'dienst' as const, deducted: r.base > 0 ? Math.round((r.vat * r.lineDebit) / r.base) : 0 })).filter((r) => r.deducted > 0);
    const withVat = [...assetsWithVat, ...servicesWithVat];
    const earlier = withVat.filter((r) => Number(r.date.slice(0, 4)) < year);
    const thisYear = withVat.filter((r) => Number(r.date.slice(0, 4)) === year);
    const perYear = earlier.reduce((n, r) => n + Math.round(r.deducted / 5), 0);
    const KOR_HERZIENING_DREMPEL: Cents = 50000;
    if (perYear >= KOR_HERZIENING_DREMPEL || thisYear.length > 0) {
      const items = [...earlier, ...thisYear];
      const services = items.filter((r) => r.kind === 'dienst');
      found.push({
        key: 'kor-herziening',
        blocking: false,
        title: perYear >= KOR_HERZIENING_DREMPEL
          ? `KOR: je moet over ${year} waarschijnlijk ${formatEuro(perYear)} aan btw-aftrek terugbetalen (herziening)`
          : `KOR: ${thisYear.length === 1 ? 'een bedrijfsmiddel' : `${thisYear.length} bedrijfsmiddelen`} van dit jaar met afgetrokken btw: herziening nagaan`,
        detail:
          (perYear >= KOR_HERZIENING_DREMPEL
            ? `Bij een roerend bedrijfsmiddel (zoals een bus, machine of laptop) waarop je btw aftrok, hoort die aftrek bij 5 jaar gebruik (het jaar van ingebruikname en de 4 jaren daarna). Gebruik je de KOR, dan zijn al je prestaties vrijgesteld en heb je geen recht op aftrek: je betaalt per jaar een vijfde van de afgetrokken btw terug. Voor ${year}: ${earlier.map((r) => `${r.name} ${formatEuro(Math.round(r.deducted / 5))}`).join('; ')}. `
            : perYear > 0 ? `Voor oudere bedrijfsmiddelen is de herziening over ${year} ${formatEuro(perYear)}: onder € 500, dus daarvoor hoef je niets terug te betalen. ` : '') +
          (thisYear.length > 0 ? `Voor ${thisYear.map((r) => r.name).join(', ')} (dit jaar in gebruik genomen) kijk je naar de volledige afgetrokken btw (${formatEuro(thisYear.reduce((n, r) => n + r.deducted, 0))}) en het deel van het jaar dat je in de KOR zat. ` : '') +
          (services.length > 0
            ? `Ook grote verbouwings- en onderhoudsdiensten aan een pand vanaf € 30.000 (bijvoorbeeld schilderwerk, isolatie of dakrenovatie) tellen sinds 2026 mee, met dezelfde 5 jaar en een vijfde per jaar: ${services.map((r) => `${r.name} (${formatDateNl(r.date)})`).join(', ')}. De app neemt daarvoor de factuurdatum als ingebruikname. Ging het niet om werk aan een pand, of was de dienst al vóór 2026 klaar? Dan telt hij niet mee: sla dit over of laat je boekhouder het nakijken. `
            : '') +
          'Dit is een schatting op basis van de btw in je boekhouding en het jaar van ingebruikname. Heb je geen aparte datum van ingebruikname ingevuld, dan gebruikt de app de aanschafdatum. Gaat het om een pand of grond (een onroerende zaak)? Dan loopt de herziening over 10 jaar (het jaar van ingebruikname en de 9 jaren daarna) en betaal je per jaar een tiende terug; dat rekent de app niet uit. Je vraagt de herziening zelf schriftelijk aan: een aangifte omzetbelasting aanvragen bij je belastingkantoor. Laat je boekhouder het bedrag bevestigen.',
        count: items.length,
        fingerprint: `${year}:${items.map((r) => `${r.kind === 'dienst' ? 'd' : ''}${r.id}:${r.date}:${r.deducted}`).join(',')}`,
        screen: 'belasting',
        items: items.map((r) => ({ kind: 'aankoop' as const, id: r.id, date: r.date, label: r.name, amount: r.deducted })),
      });
    }
  }
  // 2. Bedrijfsmiddel naar privé: de btw over de onttrekking (waarde in het economisch verkeer) boekt de app niet.
  const toPrivate = db
    .prepare(`SELECT id, name, disposed_on AS date, proceeds FROM assets WHERE disposal_kind = 'prive' AND disposed_on BETWEEN ? AND ? ORDER BY disposed_on`)
    .all(start, end) as { id: number; name: string; date: IsoDate; proceeds: Cents | null }[];
  if (toPrivate.length > 0 && !korActive(db)) {
    found.push({
      key: 'investering-prive',
      blocking: false,
      title: `${toPrivate.length === 1 ? `${toPrivate[0]!.name} is` : `${toPrivate.length} bedrijfsmiddelen zijn`} naar privé gegaan: btw over de onttrekking?`,
      detail: 'Haalde je btw af op dit bedrijfsmiddel, dan moet je mogelijk btw betalen over wat het nu waard is (onttrekking voor privé). De app boekt de vermogensovergang maar niet die btw. Laat je boekhouder het bedrag bepalen; verwerk het via een correctieboeking in deze aangifte.',
      count: toPrivate.length,
      fingerprint: toPrivate.map((r) => r.id).join(','),
      screen: 'belasting',
      items: toPrivate.map((r) => ({ kind: 'aankoop' as const, id: r.id, date: r.date, label: r.name, amount: r.proceeds })),
    });
  }
  // 3. Creditnota op een bedrijfsmiddel nadat het jaar van aanschaf al is afgerond: afschrijving en investeringsaftrek van eerdere jaren kloppen mogelijk niet meer.
  const lateCredits = db
    .prepare(
      `SELECT s.id, s.name, e.entry_date AS date, l.credit AS amount FROM asset_credit_allocations k
       JOIN assets s ON s.id = k.asset_id JOIN journal_lines l ON l.id = k.journal_line_id JOIN journal_entries e ON e.id = l.journal_entry_id
       WHERE e.entry_date BETWEEN ? AND ? AND substr(e.entry_date, 1, 4) > substr(s.acquired_on, 1, 4) ORDER BY e.entry_date`,
    )
    .all(start, end) as { id: number; name: string; date: IsoDate; amount: Cents }[];
  if (lateCredits.length > 0) {
    found.push({
      key: 'investering-credit-later',
      blocking: false,
      title: `${lateCredits.length === 1 ? 'Een creditnota' : `${lateCredits.length} creditnota's`} op een bedrijfsmiddel uit een eerder jaar`,
      detail: 'De kostprijs is verlaagd, maar de afschrijving en investeringsaftrek (KIA) van eerdere jaren zijn al verwerkt. De app past die jaren niet vanzelf aan. Vraag je boekhouder of de aangifte van het aanschafjaar gecorrigeerd moet worden.',
      count: lateCredits.length,
      fingerprint: lateCredits.map((r) => `${r.id}:${r.amount}`).join(','),
      screen: 'belasting',
      items: lateCredits.map((r) => ({ kind: 'aankoop' as const, id: r.id, date: r.date, label: r.name, amount: -r.amount })),
    });
  }

  // Btw-nummer van de afnemer: een 0%-levering of verlegde verkoop aan een EU-bedrijf is alleen juist als het nummer geldig is.
  // De app controleert alleen de vorm; VIES (op klik, bij de klant) geeft de uitslag met datum. Alleen een waarschuwing.
  const euSales = db
    .prepare(
      `SELECT DISTINCT i.id, i.number, i.invoice_date AS date, r.name AS label, REPLACE(REPLACE(REPLACE(UPPER(COALESCE(r.vat_number, '')), ' ', ''), '.', ''), '-', '') AS vat
       FROM invoices i JOIN invoice_lines l ON l.invoice_id = i.id JOIN relations r ON r.id = i.relation_id
       WHERE i.status <> 'concept' AND i.credit_of_invoice_id IS NULL AND l.vat_code IN ('icp', 'icp-dienst') AND i.invoice_date BETWEEN ? AND ? ORDER BY i.invoice_date`,
    )
    .all(start, end) as { id: number; number: string; date: IsoDate; label: string; vat: string }[];
  const viesState = (vat: string): 'geldig' | 'ongeldig' | 'onbekend' => {
    const row = vat ? (db.prepare('SELECT valid FROM vies_checks WHERE vat_number = ? AND valid IS NOT NULL ORDER BY id DESC LIMIT 1').get(vat) as { valid: number } | undefined) : undefined;
    return row ? (row.valid === 1 ? 'geldig' : 'ongeldig') : 'onbekend';
  };
  const viesTodo = euSales.map((i) => ({ ...i, state: viesState(i.vat) })).filter((i) => i.state !== 'geldig');
  if (viesTodo.length > 0) {
    const invalid = viesTodo.filter((i) => i.state === 'ongeldig').length;
    found.push({
      key: 'vies',
      blocking: false,
      title: invalid > 0
        ? `${invalid} ${invalid === 1 ? 'verkoop' : 'verkopen'} aan een EU-bedrijf met een btw-nummer dat VIES niet kent`
        : `${viesTodo.length} ${viesTodo.length === 1 ? 'verkoop' : 'verkopen'} aan een EU-bedrijf waarvan het btw-nummer niet in VIES is gecontroleerd`,
      detail: 'Een levering zonder btw naar een ander EU-land (of verlegde btw) is alleen juist als de klant een geldig btw-nummer heeft; anders kan de Belastingdienst de btw alsnog naheffen. Open de klant en kies "Controleer nu in VIES": de uitslag met datum bewaar je als bewijs. Is het nummer ongeldig, vraag de klant dan om het juiste nummer en reken tot die tijd Nederlandse btw.',
      count: viesTodo.length,
      fingerprint: viesTodo.map((i) => `${i.id}:${i.state}`).join(','),
      screen: 'werk',
      items: viesTodo.map((i) => ({ kind: 'factuur' as const, id: i.id, date: i.date, label: `${i.number} ${i.label}${i.state === 'ongeldig' ? ' (nummer ongeldig volgens VIES)' : ''}`, amount: null })),
    });
  }
  // Oninbare facturen: een vordering geldt uiterlijk 1 jaar na de uiterste betaaldatum als oninbaar; de btw mag dan terug
  // (belastingdienst.nl, Teruggaaf door oninbare vorderingen, 2026-10-04). Alleen bij het factuurstelsel, dat de app gebruikt.
  const yearAgo = `${Number(end.slice(0, 4)) - 1}${end.slice(4)}`;
  const stale = db
    .prepare(
      `SELECT i.id, i.number, i.due_date AS date, r.name AS label, i.vat_total AS vat,
         (SELECT COALESCE(SUM(l.debit - l.credit), 0) FROM journal_lines l JOIN journal_entries e ON e.id = l.journal_entry_id
          JOIN chart_of_accounts a ON a.id = l.account_id WHERE a.rgs_code = ? AND e.source_ref = 'invoice:' || i.id AND e.entry_date <= ?) AS open
       FROM invoices i JOIN relations r ON r.id = i.relation_id
       WHERE i.status <> 'concept' AND i.is_opening = 0 AND i.credit_of_invoice_id IS NULL AND i.vat_total > 0 AND i.due_date <= ?
       ORDER BY i.due_date`,
    )
    .all(ACCOUNTS.debiteuren, end, yearAgo) as { id: number; number: string; date: IsoDate; label: string; vat: Cents; open: Cents }[];
  const staleOpen = stale.filter((i) => i.open > 0);
  if (staleOpen.length > 0) {
    found.push({
      key: 'oninbaar',
      blocking: false,
      title: `${staleOpen.length === 1 ? `Factuur ${staleOpen[0]!.number}` : `${staleOpen.length} facturen`} staat meer dan een jaar open na de vervaldatum: btw terugvragen?`,
      detail: `Een vordering geldt uiterlijk 1 jaar na de uiterste betaaldatum als oninbaar. Je mag de btw dan terugvragen: in de aangifte van het tijdvak waarin dat jaar verstreken is, trek je de btw en de omzet af bij rubriek 1a of 1b. Open de factuur en kies "Afboeken als oninbaar"; de app boekt dat voor je. Komt er later alsnog betaling, dan geeft de app de btw over dat deel opnieuw aan. Heb je het zelf al in een eerdere aangifte verwerkt, sla dit dan over.`,
      count: staleOpen.length,
      fingerprint: staleOpen.map((i) => `${i.id}:${i.open}`).join(','),
      screen: 'werk',
      items: staleOpen.map((i) => ({ kind: 'factuur' as const, id: i.id, date: i.date, label: `${i.number} ${i.label}`, amount: i.open })),
    });
  }
  // Inkopen die al ruim een jaar onbetaald staan: de leverancier kan zijn btw hebben teruggevraagd; dan moet jij de voorbelasting terugbetalen.
  const stalePurchases = db
    .prepare(`SELECT p.id, p.invoice_date AS date, COALESCE(r.name, p.description) AS label, p.total FROM purchase_invoices p LEFT JOIN relations r ON r.id = p.relation_id WHERE p.status = 'open' AND p.total > 0 AND p.due_date IS NOT NULL AND p.due_date <= ? ORDER BY p.due_date LIMIT 50`)
    .all(yearAgo) as { id: number; date: IsoDate; label: string; total: Cents }[];
  if (stalePurchases.length > 0) {
    found.push({
      key: 'oninbaar-inkoop',
      blocking: false,
      title: `${stalePurchases.length} ${stalePurchases.length === 1 ? 'inkoopfactuur' : 'inkoopfacturen'} al meer dan een jaar na de vervaldatum onbetaald`,
      detail: 'Betaal je een inkoopfactuur niet, dan moet je de btw die je aftrok terugbetalen: zodra vaststaat dat je niet betaalt, en uiterlijk een jaar na de uiterste betaaldatum (artikel 29 Wet OB). Open de aankoop en kies "Btw terugnemen": de app boekt het over het openstaande deel. Betaal je later alsnog, dan trek je die btw weer af, en de app doet dat vanzelf bij de betaling. Is de factuur kwijtgescholden of betwist, laat dan je boekhouder meekijken.',
      count: stalePurchases.length,
      fingerprint: stalePurchases.map((p) => p.id).join(','),
      screen: 'aankopen',
      items: stalePurchases.map((p) => ({ kind: 'aankoop' as const, id: p.id, date: p.date, label: p.label, amount: -p.total })),
    });
  }

  // Rekening-courant met de Belastingdienst: na elke aangifte en betaling hoort die op nul te staan
  // (of op het bedrag van de vorige aangifte als dat nog betaald moet worden).
  // Saldo tot het eind van deze periode, zonder de boeking van deze aangifte zelf: de betaling van de vorige
  // aangifte valt meestal in deze periode. Verwacht: nul (betaald) of precies de vorige aangifte (nog te betalen).
  const afrekening = (
    db
      .prepare(
        `SELECT COALESCE(SUM(l.debit - l.credit), 0) AS s FROM journal_lines l
         JOIN journal_entries e ON e.id = l.journal_entry_id JOIN chart_of_accounts a ON a.id = l.account_id
         WHERE a.rgs_code = ? AND e.entry_date <= ? AND COALESCE(e.source_ref, '') <> ?`,
      )
      .get(ACCOUNTS.btwAfrekening, end, `vat:${period.key}`) as { s: number }
  ).s;
  const verwacht = -(payable.previous ?? 0);
  if (afrekening !== 0 && afrekening !== verwacht) {
    found.push({
      key: 'btw-afrekening',
      blocking: false,
      title: `De rekening met de Belastingdienst staat op ${formatEuro(Math.abs(afrekening))} ${afrekening < 0 ? 'te betalen' : 'te ontvangen'}`,
      detail: `Voor deze aangifte hoort die rekening op nul te staan, of op het bedrag van de vorige aangifte (${formatEuro(Math.abs(payable.previous ?? 0))}) als dat nog ${(payable.previous ?? 0) < 0 ? 'terugkomt van' : 'betaald moet worden aan'} de Belastingdienst. Dit verschil betekent meestal dat een betaling aan of teruggave van de Belastingdienst niet (of voor een ander bedrag) is gekoppeld, dat een teruggave nog niet is uitbetaald, of dat een suppletie nog niet is betaald. Bekijk de boekingen en koppel de betaling.`,
      count: 1,
      fingerprint: String(afrekening),
      screen: 'bank',
      account: { rgs: ACCOUNTS.btwAfrekening, upTo: end },
    });
  }

  if (turnover && Math.abs(turnover.aangifte - turnover.grootboek) >= RATE_TOLERANCE) {
    const diff = turnover.grootboek - turnover.aangifte;
    const rest = diff - turnover.jaarovergang - turnover.correcties;
    found.push({
      key: 'omzet-afstemming',
      blocking: false,
      title: `De omzet in je btw-aangiftes van ${turnover.year} wijkt ${formatEuro(Math.abs(diff))} af van je omzet in de boekhouding`,
      detail:
        `Aangiftes: ${formatEuro(turnover.aangifte)}, boekhouding: ${formatEuro(turnover.grootboek)}. Een boekhouder zoekt dit altijd uit, want de Belastingdienst vergelijkt de omzet in de btw-aangifte met die in de inkomstenbelasting. ` +
        `Daarvan komt ${formatEuro(turnover.jaarovergang)} door facturen die in een ander jaar in de aangifte staan dan in de boekhouding (jaarovergang) en ${formatEuro(turnover.correcties)} door een correctie die via een suppletie loopt of al is afgehandeld. ` +
        (rest !== 0 ? `Onverklaard blijft ${formatEuro(rest)}: zoek dat uit.` : 'Het verschil is daarmee volledig verklaard.'),
      count: 1,
      fingerprint: `${turnover.year}:${turnover.aangifte}:${turnover.grootboek}`,
      screen: 'belasting',
    });
  }

  if (payable.previous !== null && payable.previous !== 0) {
    const diff = payable.current - payable.previous;
    if (Math.abs(diff) >= BIG_CHANGE_MIN && Math.abs(diff) >= Math.abs(payable.previous) / 2) {
      found.push({
        key: 'groot-verschil',
        blocking: false,
        title: `Veel ${diff > 0 ? 'meer' : 'minder'} btw dan vorige keer`,
        detail: `Nu ${formatEuro(payable.current)}, vorige keer ${formatEuro(payable.previous)}. Klopt dat? Dit is alleen een signaal.`,
        count: 1,
        fingerprint: `${payable.current}:${payable.previous}`,
        screen: 'belasting',
      });
    }
  }

  const skips = db.prepare(`SELECT task_key, fingerprint, reason FROM task_skips WHERE task_key LIKE ?`).all(`vat-check:${period.key}:%`) as { task_key: string; fingerprint: string; reason: string }[];
  return found.map((c) => {
    const skip = skips.find((s) => s.task_key === skipKey(period.key, c.key) && s.fingerprint === c.fingerprint);
    return { ...c, skipped: !!skip, skipReason: skip?.reason ?? null };
  });
}
