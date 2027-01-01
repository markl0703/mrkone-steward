# MRKOne Steward

Steward-app voor MRKOne Motorsport, los van de stream-app MRKOne TV (gesplitst op 1 januari 2027). Voor stewards bij events en public races, op hun eigen pc, terwijl ze zelf als toeschouwer in ACC op de server zitten (ACC in een venster of borderless).

## Installeren
1. Installeer `MRKOne Steward Setup x.y.z.exe` (GitHub Releases van deze repo).
2. MRKOne Steward leest `Documenten\Assetto Corsa Competizione\Config\broadcasting.json` zelf (poort en wachtwoorden). Staat MRKOne TV al op deze pc, dan neemt MRKOne Steward bij de eerste start de trackmaps en de stewardcode daarvan over.
3. Start ACC, ga als toeschouwer op de server en start MRKOne Steward. Bovenin moet CONNECTED staan.
4. Vul je stewardcode in (site, Stewards, tab In game) en druk op Log in.

MRKOne Steward draait op poort 8091, MRKOne TV op 8090: beide kunnen op dezelfde pc draaien.

## Wat het doet
- Bovenin altijd LIVE of REPLAY (paarse balk met auto, camera en resterende tijd); een trackmap waarop je een auto aanklikt (gekozen rood, nieuwste incident oranje).
- Stand met PIT en straffen; klik op een naam (of kies hem in de lijst) en die auto komt in beeld, met de camera die je kiest (TV, onboard, heli, ...).
- Replay van de laatste 10, 20, 30 of 60 s van die auto, en een lijst met incidenten: contacten die ACC meldt binnen 6 s van elkaar en dicht bij elkaar op de baan zijn één incident, met de betrokken auto's (Watch = replay van 8 s voor het eerste tot 5 s na het laatste contact); camera standaard Chase (de auto van achter), alleen anders als je een andere kiest, en na een replay of als ACC zelf wisselt zet MRKOne Steward hem terug.
- Straf: naam kiezen, straf kiezen (waarschuwing, +5/+15 s, DT, SG10/20/30, DSQ, SR-punten, kick, tempban, wissen), bij waarschuwing, SR en ban een reden; na bevestigen typt MRKOne Steward het commando in de chat van ACC.
- Alles is geblokkeerd tot je op Log in drukt: dat typt `/steward <code>` (je eigen code van de site, Stewards, tab In game; bewaard op deze pc, nooit getoond).
- Typen gaat met een klein PowerShell-script (`src/chatkeys.ps1`): ACC kort naar voren, de chattoets (instelbaar: Enter, T, Y of `), de regel, Enter, en terug naar MRKOne Steward. Er wordt alleen getypt zolang het venster vooraan echt van ACC is.

## Ontwikkelen
- `npm start`: de app
- `npm run server`: alleen de server (data in `data/`)
- `npm run fake-acc -- --port 9100 --speed 3`: nep-ACC die een race afspeelt; zet de ACC-poort in `data/settings.json` op 9100
- `npm run dist`: installer in `release/`
- Test het intypen in de ACC-chat nooit op een pc waar iemand anders werkt: de toetsen gaan naar het venster dat vooraan staat.
