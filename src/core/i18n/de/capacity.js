// Was ein Projekt mit den Grenzen eines Rechners sagt.
export default {
  title: 'Zu viel für diesen Rechner',
  reason: {
    photos:
      '{n, number} Fotos sind mehr, als dieser Rechner schafft ({max, number}). Die Ergebnisse lassen sich weiter ansehen und veröffentlichen.',
    depth:
      'Detail {detail} passt nicht auf diesen Rechner: {w, number, ::.000} Gigapixel Tiefenkarten, die Grenze ist {max, number, ::.000}.',
    maps: 'Die Tiefenkarten haben Detail {detail}, das nicht auf diesen Rechner passt: {w, number, ::.000} Gigapixel, die Grenze ist {max, number, ::.000}.',
    detail: 'Detail {detail} ist zu viel für diesen Rechner. Das höchste ist {max}.',
    memory: 'Die dichte Punktwolke passt nicht in das Speicherbudget.',
    offer: '{reason} Detail {detail} passt.',
    noDetail: '{reason} Kein niedrigeres Detail passt: weniger Fotos oder einen größeren Rechner verwenden.',
  },
  useDetail: 'Detail {detail} verwenden',
  remakeDepth: 'Tiefenkarten mit Detail {detail} erstellen',
  mesh: {
    title: 'Das Mesh passt nicht in den Speicher',
    quality: 'Dieser Browser kann ein so feines Mesh nicht lösen. Mit Qualität {quality} neu erstellen?',
    depth: 'Dieser Browser kann ein so feines Mesh nicht lösen. Mit um eins verringerter Octree-Tiefe neu erstellen?',
    run: 'Neu erstellen',
  },
  gcp: {
    title: 'GCP-Genauigkeit',
    lede: '{n, plural, one {# Punkt hat} other {# Punkte haben}} keine Genauigkeit. Punkte ohne Genauigkeit haben keine Wirkung auf die Ausgleichung.',
    points: 'Punkte: {names}',
    accuracy: 'Genauigkeit dieser Punkte',
    choose: 'Wählen…',
    chooseFirst: 'Zuerst eine Genauigkeit wählen',
    apply: 'Setzen und fortfahren',
    skip: 'Ohne fortfahren',
  },
  waitForIndex: 'Warten auf den Punktwolkenindex von „{name}“',
  estimate: 'Noch etwa {time} bis zum Orthofoto (Schätzung)',
  labelled: '{label} · {estimate}',
}
