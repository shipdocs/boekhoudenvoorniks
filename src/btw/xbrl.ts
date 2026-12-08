import type { VatReport } from './btw';
import type { CompanySettings } from '../settings/settings';
import { escapeHtml } from '../documents/render';

/**
 * Genereert een XBRL-instance voor de aangifte omzetbelasting (SBR / Nederlandse Taxonomie).
 *
 * STATUS: voorbereiding voor fase 3 (directe aangifte via Digipoort). Elk aangiftejaar gebruikt
 * de bijbehorende Nederlandse Taxonomie. De volledige instance MOET gevalideerd
 * worden tegen de actuele NT-release en de Belastingdienst-testomgeving voordat dit gebruikt wordt
 * (zie GitHub-issue "Digipoort/SBR aansluiting"). Tot die tijd: alleen export, niet indienen.
 */
const TAXONOMY_BY_YEAR = new Map([
  ['2026', { version: 'NT20-BD-20251210', path: 'nt20/bd/20251210' }],
  ['2027', { version: 'NT21-BD-20261209', path: 'nt21/bd/20261209' }],
]);

const CONCEPTS: Record<string, { omzet?: string; btw?: string }> = {
  '1a': { omzet: 'TaxedTurnoverSuppliesServicesGeneralTariff', btw: 'ValueAddedTaxSuppliesServicesGeneralTariff' },
  '1b': { omzet: 'TaxedTurnoverSuppliesServicesReducedTariff', btw: 'ValueAddedTaxSuppliesServicesReducedTariff' },
  '1d': { btw: 'ValueAddedTaxPrivateUse' },
  '1e': { omzet: 'SuppliesServicesNotTaxed' },
  '2a': { omzet: 'TurnoverSuppliesServicesByWhichVATTaxationIsTransferred', btw: 'ValueAddedTaxSuppliesServicesByWhichVATTaxationIsTransferred' },
  '3a': { omzet: 'SuppliesToCountriesOutsideTheEC' },
  '3b': { omzet: 'SuppliesToCountriesWithinTheEC' },
  '4a': { omzet: 'TurnoverFromTaxedSuppliesFromCountriesOutsideTheEC', btw: 'ValueAddedTaxOnSuppliesFromCountriesOutsideTheEC' },
  '4b': { omzet: 'TurnoverFromTaxedSuppliesFromCountriesWithinTheEC', btw: 'ValueAddedTaxOnSuppliesFromCountriesWithinTheEC' },
  '5a': { btw: 'ValueAddedTaxOwed' },
  '5b': { btw: 'ValueAddedTaxOnInput' },
  '5g': { btw: 'ValueAddedTaxOwedToBePaidBack' },
};

export function buildVatXbrl(report: VatReport, company: CompanySettings): string {
  const year = report.period.start.slice(0, 4);
  const taxonomy = TAXONOMY_BY_YEAR.get(year);
  if (!taxonomy || report.period.end.slice(0, 4) !== year) {
    throw new Error('Deze XBRL-testexport ondersteunt alleen aangiftetijdvakken binnen 2026 of binnen 2027');
  }
  const taxonomyBase = `http://www.nltaxonomie.nl/${taxonomy.path}`;
  const vatId = company.omzetbelastingNumber?.replace(/\s/g, '').toUpperCase();
  if (!vatId || !/^\d{9}B\d{2}$/.test(vatId)) throw new Error('Vul je omzetbelastingnummer in bij Instellingen (9 cijfers, B en 2 cijfers; zonder NL). Gebruik het nummer voor de Belastingdienst, niet je btw-id op facturen.');
  const facts: string[] = [];
  for (const r of report.rubrieken) {
    const c = CONCEPTS[r.code];
    if (!c) continue;
    if (c.omzet && r.omzetEuro !== null) facts.push(`  <bd-i:${c.omzet} contextRef="Msg" unitRef="EUR" decimals="INF">${r.omzetEuro}</bd-i:${c.omzet}>`);
    if (c.btw && r.btwEuro !== null) facts.push(`  <bd-i:${c.btw} contextRef="Msg" unitRef="EUR" decimals="INF">${r.btwEuro}</bd-i:${c.btw}>`);
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<!-- Gegenereerd door BoekhoudenVoorNiks — ${taxonomy.version} (OB ${year}, testexport): NIET INDIENEN zonder validatie -->
<xbrli:xbrl xml:lang="nl"
  xmlns:xbrli="http://www.xbrl.org/2003/instance"
  xmlns:link="http://www.xbrl.org/2003/linkbase"
  xmlns:xlink="http://www.w3.org/1999/xlink"
  xmlns:iso4217="http://www.xbrl.org/2003/iso4217"
  xmlns:bd-i="${taxonomyBase}/dictionary/bd-data">
  <link:schemaRef xlink:type="simple" xlink:href="${taxonomyBase}/entrypoints/bd-rpt-ob-aangifte-${year}.xsd"/>
  <xbrli:context id="Msg">
    <xbrli:entity><xbrli:identifier scheme="www.belastingdienst.nl/omzetbelastingnummer">${escapeHtml(vatId)}</xbrli:identifier></xbrli:entity>
    <xbrli:period><xbrli:startDate>${report.period.start}</xbrli:startDate><xbrli:endDate>${report.period.end}</xbrli:endDate></xbrli:period>
  </xbrli:context>
  <xbrli:unit id="EUR"><xbrli:measure>iso4217:EUR</xbrli:measure></xbrli:unit>
${facts.join('\n')}
</xbrli:xbrl>
`;
}

/** Interface voor de toekomstige Digipoort-koppeling; implementatie volgt na ODB-aanmelding + PKIoverheid-certificaat. */
export interface VatSubmissionChannel {
  submit(xbrl: string): Promise<{ reference: string }>;
  status(reference: string): Promise<'ontvangen' | 'verwerkt' | 'afgekeurd'>;
}
