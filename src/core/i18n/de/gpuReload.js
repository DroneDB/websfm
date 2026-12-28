export default {
  title: 'Die Seite wurde nach einem Fehler der Grafikkarte neu geladen',
  continues:
    'Die Grafikkarte ist zweimal ausgefallen. Der angehaltene Lauf ({stage}) wird dort fortgesetzt, wo er angehalten wurde.{workflow, select, yes { Diese Schritte des Ablaufs wurden nicht ausgeführt: {steps}.} other {}}',
  toCpuTitle: '{stage}: jetzt auf dem Prozessor',
  toCpu:
    'Die Grafikkarte ist zweimal ausgefallen. Der Schritt läuft auf dem Prozessor weiter, was länger dauert. Das Fortschrittsfenster zeigt die restliche Zeit.{depth, select, yes { Mit „Abbrechen“ bleiben die bereits berechneten Tiefenkarten erhalten, und ein fortgesetzter Lauf kann die Grafikkarte wieder nutzen. Ein Wechsel zur Methode „Fast“ beginnt von vorn.} other {}}',
}
