import type { Services } from '../services';
import { BANK_FEED } from '../shared/bank-feed';
import { autoProcessAfterRound } from '../bankfeed/auto-after-round';

/** Het feedblok van de bestaande start-/zesuurstaak; geen eigen planning of lock. */
export async function runBackgroundFeeds(
  services: Pick<Services, 'integrations' | 'bankFeed' | 'inbox'>,
  emit: (event: string, payload: unknown) => void,
  log: (...args: unknown[]) => void,
): Promise<void> {
  try {
    const results = await services.integrations.syncAllEnabled();
    if (Object.keys(results).length > 0) emit('integrations', results);
  } catch (e) {
    log('Synchronisatie mislukt', e);
  }
  // De releasevlag blijft uit tot de echte-bankproef klaar is. In die toestand doet de
  // bestaande achtergrondtaak niets met Ponto en produceert zij ook geen verwachte foutlog.
  if (BANK_FEED.available) {
    let summary: { importedAny: boolean } | undefined;
    // De voorafcontrole staat binnen dezelfde afscherming als de ronde zelf: ook een fout bij
    // het lezen van de instellingen, de veilige opslag of de database mag hooguit deze ene
    // vaste regel loggen. `runBackgroundFeeds` wordt met `void` aangeroepen; een doorgegeven
    // fout zou een onafgevangen afwijzing worden.
    try {
      const work = services.bankFeed.backgroundWork();
      // Geen koppeling: wie Ponto niet gebruikt heeft niets op te halen, en dat is geen fout.
      // Vroeger startte de ronde toch, brak meteen af op de ontbrekende inloggegevens en
      // schreef bij elke start en elke zesuursronde een foutregel in het log.
      if (work === 'inloggegevens-onleesbaar') {
        // Wél een koppeling, maar de inloggegevens zijn onbruikbaar: betalingen blijven liggen,
        // dus dit hoort zichtbaar te blijven. Een vaste tekst, nooit de oorzaak of een geheim.
        log('Bankfeed ophalen mislukt', 'De inloggegevens voor de bankfeed zijn niet leesbaar.');
      } else if (work === 'ophalen') {
        summary = await services.bankFeed.round();
      }
    } catch {
      // Ook een onverwacht geworpen object of Error.message kan providerdata bevatten.
      log('Bankfeed ophalen mislukt', 'De bankfeedronde kon niet worden uitgevoerd.');
    }
    // Het automatisch verwerken in de achtergrondtaak draait vóór dit blok; zonder deze stap wachtten
    // opgehaalde betalingen tot de volgende ronde, zes uur later (#459).
    if (summary) {
      try {
        const { auto } = autoProcessAfterRound(services.inbox, summary);
        if (auto && auto.matched + auto.booked > 0) emit('auto-processed', auto);
      } catch (e) {
        log('Automatisch verwerken na de bankfeed mislukt', e);
      }
    }
  }
}
