// Deutsch: In DroneDB veröffentlichen, und die Texte für Uploads, die andere
// DroneDB-Dialoge mitbenutzen.
export default {
  title: 'In DroneDB veröffentlichen',
  loading: 'Produkte werden geprüft…',
  checking: 'Es wird nach bereits vorhandenen Dateien gesucht…',
  noDataset:
    'Dieses Projekt ist mit keinem DroneDB-Datensatz verbunden. Starten Sie es aus dem Datensatz im Hub, um seine Ergebnisse zu veröffentlichen.',
  nothing: 'Noch nichts zu veröffentlichen: ein Produkt erzeugen oder GCPs markieren.',
  nothingSelected: 'Wählen Sie etwas zum Veröffentlichen',
  column: { product: 'Produkt', format: 'Format', size: 'Größe', state: 'Zustand' },
  kind: { ortho: 'Orthofoto', dsm: 'DSM', dtm: 'DTM', cloud: 'Punktwolke', mesh: 'Mesh' },
  about: '≈ {size}',
  ready: 'Bereit',
  unavailable: {
    'no-crs': 'Kein Koordinatensystem: zuerst das Modell georeferenzieren, dann erneut erzeugen.',
    'no-file': 'Die gespeicherte Orthofoto-Datei fehlt: das Orthofoto erneut erzeugen.',
    'crs-not-writable': 'Die Datei kann dieses Koordinatensystem nicht benennen: eines mit EPSG-Code verwenden.',
    'crs-geographic': 'Ein Mesh braucht Meter: ein projiziertes Koordinatensystem verwenden.',
    'imported':
      'Nicht veröffentlicht: importierte Daten oder eine Wolke, die nicht in den Speicher passt. Nur hier erzeugte Produkte werden veröffentlicht.',
    'removed': 'Das Produkt wurde entfernt.',
  },
  gcp: {
    write: 'Die GCP-Markierungen als gcp_list.txt schreiben',
    content:
      '{points, plural, one {# Punkt} other {# Punkte}}, {marks, plural, one {# Markierung} other {# Markierungen}}',
    unassigned: '{n, plural, one {# Markierung ohne Foto wird} other {# Markierungen ohne Foto werden}} weggelassen.',
    sameName:
      'Nicht geschrieben: Fotos mit Markierungen haben denselben Dateinamen, und die Datei benennt ein Foto nur damit. {names}',
    failed: 'Nicht geschrieben: {message}',
  },
  folder: {
    label: 'Ordner im Datensatz',
    invalid: 'Einen Ordner wie ergebnisse/juli eingeben, ohne "..", leere Namen oder Backslashes.',
  },
  publish: 'Veröffentlichen',
  cancel: 'Veröffentlichen abbrechen',
  retry: 'Fehlgeschlagene wiederholen',
  making: '"{name}" wird erzeugt…',
  success: 'Alles ist im Datensatz.',
  openFolder: 'Den Ordner in DroneDB öffnen',
  state: { waiting: 'Wartet', sending: 'Lädt hoch', paused: 'Angehalten', done: 'Fertig', failed: 'Fehlgeschlagen' },
  session: {
    ended: 'Ihre DroneDB-Sitzung ist beendet. Der Upload wartet, bis Sie sich erneut anmelden.',
    signIn: 'Anmelden',
    continue: 'Fortfahren',
  },
  conflict: {
    intro: 'Diese Dateien sind bereits vorhanden. Wählen Sie für jede, was geschehen soll.',
    replace: 'Ersetzen',
    newName: 'Neuer Name',
    replaceAll: 'Alle ersetzen',
    newAll: 'Neuer Name für alle',
    choose: 'Für jede Ersetzen oder Neuer Name wählen',
    go: 'Fortfahren',
    writes: 'Geschrieben als:',
    meshFolder:
      'Das Mesh kommt in einen neuen Ordner: DroneDB erkennt ein Ergebnis am Ordnernamen websfm_model, der bleibt.',
    keepsSidecar:
      'Das vorhandene Mesh hat eine Georeferenz-Datei, dieses nicht: beim Ersetzen bekäme es jene Position.',
  },
  failure: {
    notSent: 'Nicht gesendet: {name} ist zuvor fehlgeschlagen.',
    produce: 'Die Datei konnte nicht erzeugt werden: {message}',
    noFreeName: 'Es wurde kein freier Name gefunden',
  },
  reason: {
    changed: 'Die Datei im Datensatz wurde geändert.',
    exists: 'Eine Datei dieses Namens ist bereits vorhanden. {message}',
    inProgress: 'Der Server verarbeitet diesen Upload noch.',
    refused: 'Der Server hat die Datei abgelehnt: {message}',
    tooLarge: 'Die Datei ist größer, als der Server annimmt. {message}',
    quota: 'Nicht genug Speicherplatz: {message}',
    unauthorized: 'Ihre Sitzung ist beendet. Melden Sie sich erneut an.',
    forbidden: 'Sie dürfen in diesen Datensatz nicht hochladen. {message}',
    notFound: 'Der Datensatz wurde nicht gefunden. {message}',
    unavailable: 'Der Server ist nicht erreichbar: {message}',
    network: 'Keine Antwort vom Server.',
    busy: 'Der Datensatz blieb belegt: {message}',
    cancelled: 'Abgebrochen.',
    incomplete: 'Dem Server fehlen Teile der Datei.',
    sizeMismatch: 'Die Datei hat sich beim Senden geändert.',
    sourceChanged: 'Das Projekt hat sich beim Senden geändert. Senden Sie es noch einmal.',
    sourceUnreadable: 'Eine Datei des Projekts konnte nicht gelesen werden.',
    http: 'Der Server antwortete mit einem Fehler: {message}',
    outcomeUnknown: 'Sie kann trotzdem angekommen sein: prüfen Sie den Ordner.',
  },
}
