// A step that leaves the GPU while it runs (core/leftGpu.js).
export default {
  cause: {
    'gpu-failed': 'Die Grafikkarte hat einen Fehler gemeldet.',
    'gpu-errors': 'Die Grafikkarte ist wiederholt gescheitert.',
    'device-lost': 'Der Browser hat die Grafikkarte verloren.',
    'gpu-check': 'Die Ergebnisse der Grafikkarte stimmten nicht mit denen des Prozessors überein.',
    'shader': 'Der Browser konnte das Programm für die Grafikkarte nicht übersetzen.',
    'too-small': 'Die Grafikkarte ist für diesen Schritt zu klein.',
    'no-adapter': 'Die Grafikkarte ist nicht mehr verfügbar.',
    'cpu-faster': 'Der Prozessor gleicht auf diesem Computer schneller ab als die Grafikkarte.',
  },
  depth: {
    title: 'Tiefenkarten auf den Prozessor verlegt',
    message:
      '{cause} Der Lauf macht mit der Methode {method, select, full {Full} other {Fast}} auf dem Prozessor weiter. ' +
      '{known, select, yes {Restdauer: {time}.} other {Die Restdauer wird nach der ersten Karte dort angezeigt.}} ' +
      '{returns, select, yes {Er kehrt zur Grafikkarte zurück, sobald der Browser wieder eine liefert. } other {}}' +
      'Abbrechen behält die fertigen Karten, und ein fortgesetzter Lauf kann wieder die Grafikkarte nutzen.' +
      '{method, select, full { Ein Wechsel zur Methode Fast beginnt wieder bei null.} other {}}',
    backTitle: 'Tiefenkarten wieder auf der Grafikkarte',
    back:
      'Die Grafikkarte ist wieder verfügbar, der Lauf macht dort weiter.' +
      '{known, select, yes { Restdauer: {time}.} other {}}',
  },
  match: {
    title: 'Der Merkmalsabgleich läuft auf dem Prozessor weiter',
    message:
      '{cause} Der Lauf macht mit demselben Matcher auf dem Prozessor weiter. ' +
      '{known, select, yes {Restdauer für diese Bildpaare: {time}.} other {Die Restdauer wird nach den ersten Bildpaaren dort angezeigt.}} ' +
      '{returns, select, yes {Er kehrt zur Grafikkarte zurück, sobald der Browser wieder eine liefert. } other {}}' +
      '{faster, select, yes {Abbrechen behält die abgeglichenen Paare.} other {Abbrechen behält die abgeglichenen Paare, und ein fortgesetzter Lauf kann wieder die Grafikkarte nutzen.}}',
    backTitle: 'Der Merkmalsabgleich läuft wieder auf der Grafikkarte',
    back:
      'Die Grafikkarte ist wieder verfügbar, der Lauf macht dort weiter. ' +
      '{known, select, yes {Restdauer für diese Bildpaare: {time}.} other {Die Restdauer wird nach den ersten Bildpaaren dort angezeigt.}}',
  },
  texture: {
    title: 'Die Textur wird auf dem Prozessor gerechnet',
    message:
      '{cause} {again, select, yes {Was jedes Foto vom Mesh sieht, wird vom ersten Foto an neu bestimmt, auf dem Prozessor und mit denselben Einstellungen.} ' +
      'other {Wo sie abweichen, bestimmt der Prozessor, was die Fotos vom Mesh sehen, mit denselben Einstellungen.}} ' +
      '{known, select, yes {Dauer dieses Teils: {time}.} other {Die Dauer dieses Teils wird nach den ersten Fotos angezeigt.}} ' +
      'Abbrechen behält nichts von der Textur.',
  },
  flexglue: {
    title: 'FlexGlue hat die Grafikkarte verloren',
    message:
      'FlexGlue läuft nur auf der Grafikkarte, und diese meldet jetzt Fehler; auf dem Prozessor kann es nicht weitermachen. Die Bildpaare ab hier scheitern. ' +
      'Abbrechen behält die abgeglichenen Paare. Laden Sie danach die Seite neu und setzen Sie den Lauf fort, oder wählen Sie einen anderen Matcher.',
  },
}
