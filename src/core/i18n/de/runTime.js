// Wie lange ein Schritt zuletzt dauerte, in der Fußzeile seines Dialogs (core/runTimes.js).
export default {
  seconds: '{n, number} s',
  minutes: '{n, number} min',
  hours: '{h, number} h {m, number} min',
  about: 'etwa {time}',
  atLeast: 'mindestens {time}',
  unknown: 'unbekannt',
  same: 'Etwa {time}, wie beim letzten Lauf',
  scaled: 'Etwa {time}, nach dem letzten Lauf mit {n, plural, one {# Foto} other {# Fotos}}',
  lastOn: 'Der letzte Lauf dauerte {time} mit {n, plural, one {# Foto} other {# Fotos}}',
  lastOther: 'Der letzte Lauf, mit anderen Einstellungen, dauerte {time} mit {n, plural, one {# Foto} other {# Fotos}}',
  lastSize:
    'Der letzte Lauf dauerte {time} mit {n, plural, one {# Foto} other {# Fotos}}; seine Rastergröße wurde nicht gespeichert',
  title: 'Auf diesem Computer gemessen, beim letzten Lauf dieses Schritts in diesem Projekt',
}
