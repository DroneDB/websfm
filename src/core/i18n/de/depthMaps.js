// Tiefenkarten rechnen (components/modals/pipeline/DepthMapsModal.vue) und die Wirkung
// seiner Schritte (core/stepEffects/depthMaps.js).
export default {
  title: 'Tiefenkarten rechnen',
  run: 'Tiefenkarten rechnen',
  area: {
    suggestion:
      'Die Fotos sehen das {ratio, number, ::.0}-Fache des Bodens innerhalb des Flugumrisses. Ein Interessengebiet lässt den Rest weg: Fotos, die es nicht sehen können, bekommen keine Tiefenkarte, und die dichte Punktwolke und die Produkte enden an seinem Rand. Tiefenkarten rechnen läuft so oder so.',
    use: 'Flugumriss verwenden',
    taken: 'Die Region ist jetzt der Flugumriss. Ändern oder entfernen unter Werkzeuge ▸ Modell ▸ Region.',
  },
  quality: {
    label: 'Qualität',
    auto: { label: 'Automatisch', blurb: 'Hoch, wenn es schnell geht und passt, sonst Mittel' },
    low: { label: 'Niedrig', blurb: '⅛ Original · am schnellsten' },
    medium: { label: 'Mittel', blurb: '¼ Original · ausgewogen' },
    high: { label: 'Hoch', blurb: '½ Original · dichter, langsamer' },
    ultra: { label: 'Ultra', blurb: 'Volle Auflösung · am langsamsten' },
    overridden:
      'Überschrieben: Die Arbeitsauflösung ist unter Erweitert auf {px, number} px festgelegt. Wählen Sie eine Karte, um wieder die Qualität zu nutzen.',
    recommended: 'Empfohlen: {label} – {reason}',
  },
  step: {
    resolution: 'Arbeitsauflösung und Nachbarbilder',
    patchMatch: 'PatchMatch',
    speckle: 'Jede Tiefenkarte bereinigen',
    crossView: 'Zwischen Ansichten prüfen',
  },
  field: {
    maxDim: {
      label: 'Arbeitsauflösung festlegen',
      hint: 'Leer lassen, um sie aus der Qualität abzuleiten. Eine Speicherprüfung vorab fängt sehr große Werte ab.',
    },
    maxSources: {
      label: 'Nachbarbilder pro Bild',
      hint: 'Benachbarte Bilder, mit denen jedes Referenzbild verglichen wird (gewählt nach gemeinsamen Verknüpfungspunkten).',
    },
    bestK: {
      label: 'Gemittelte Nachbarbilder (best-K)',
      hint: 'Je Pixel die K am besten passenden Nachbarbilder mitteln. Leer = automatisch (≈ die Hälfte, 1–4).',
    },
    keepMaps: { label: 'Gültige Tiefenkarten behalten' },
    method: {
      label: 'Methode',
      hint: 'Full ist genauer und vollständiger; es dauert auf einer GPU etwa 2–3-mal so lange, ohne eine ein Vielfaches.',
      auto: 'Auto (Full auf der Grafikkarte, Fast auf dem Prozessor)',
      full: 'Full (ACMH, planare Priors, geometrischer Durchgang)',
      fast: 'Fast (best-K, ein Durchgang)',
    },
    window: {
      label: 'Radius des Korrelationsfensters',
      hint: 'Halbe Größe des Korrelationsfensters (1–5 ⇒ 3×3…11×11). Größer hilft bei texturarmen Flächen.',
    },
    iterations: {
      label: 'Iterationen (je Ebene)',
      hint: 'Ausbreitungs- und Verfeinerungsdurchläufe auf der feinsten Pyramidenebene (gröbere Ebenen bekommen mehr).',
    },
    speckleFilter: {
      label: 'Speckle- / Medianfilter',
      hint: 'Bereinigt das Tiefenrauschen jedes Bildes (entfernt fliegende Pixel, glättet zum lokalen Median) vor der Fusion.',
    },
    filterRelTol: {
      label: 'Speckle-Toleranz',
      hint: 'Ein Pixel verwerfen, dessen Tiefe um mehr als diesen Wert vom Median seiner 3×3-Umgebung abweicht. Kleiner = strenger.',
    },
    geomConsistency: {
      label: 'Konsistenz zwischen Ansichten',
      hint: 'Behält nur Pixel, deren Tiefe andere Ansichten unabhängig bestätigen. Entfernt Himmel und Vegetation, die kein photometrischer Filter erkennt.',
    },
    flatFill: {
      label: 'Überbelichtete Flächen füllen',
      hint: 'Ein bis zum Weiß überbelichtetes Dach oder ein solcher Weg hat keine Tiefe. Die Fläche erhält die Ebene, auf der die Tiefen ringsum liegen; ihre Punkte werden in der Wolke als synthetisch markiert.',
    },
    twoPhotoDepths: {
      label: 'Boden, den zwei Fotos sehen',
      hint: 'Wo nur ein weiteres Foto einen Punkt sieht, ist dessen Übereinstimmung der einzige Beleg. „Wo verbunden“ behält solchen Boden nur neben Boden, den mehr Fotos bestätigen.',
      all: 'Alles behalten',
      joined: 'Wo verbunden',
      none: 'Nichts',
    },
    maxGeomCost: {
      label: 'Übereinstimmungstoleranz',
      hint: 'Wie genau die eigene Tiefe einer anderen Ansicht zu diesem Pixel zurückführen muss. Kleiner = strenger.',
    },
    minConsistent: {
      label: 'Übereinstimmende Ansichten',
      hint: 'Mindestzahl anderer Ansichten, die übereinstimmen müssen. Leer = automatisch: 1 für Objektaufnahmen, 2 für Luftbild / Kartierung.',
    },
    minGeomAngleDeg: {
      label: 'Minimale Parallaxe',
      hint: 'Eine Ansicht zählt nur, wenn sie den Punkt unter mindestens diesem Winkel sieht. 0 schaltet ab.',
    },
    minNcc: {
      label: 'Minimale NCC',
      hint: 'Absolute photometrische Untergrenze je Pixel (0–1). Der Kostenfilter der dichten Punktwolke ist darüber nur eine lockere Absicherung.',
    },
  },
  auto: {
    title: 'Detailstufe der Tiefenkarten',
    line: 'Automatische Detailstufe {detail}: {why}.',
    pending:
      'Automatisch: Hoch oder Mittel, gewählt durch eine kurze Zeitmessung nach dem Start und angezeigt, bevor die Karten entstehen.',
    withNotice: '{line} {notice}',
    replaces:
      '{n, plural, one {Die gespeicherte Tiefenkarte hat} other {Die # gespeicherten Tiefenkarten haben}} eine andere Detailstufe oder Größe und {n, plural, one {wird} other {werden}} neu berechnet.',
    start: 'Mit {detail} starten',
    use: '{detail} verwenden',
    reason: {
      kept: 'sie wurde für diese Fotos schon gewählt',
      estimate: 'die Tiefenkarten in Hoch werden auf {time} geschätzt',
      slow: 'die Tiefenkarten in Hoch werden auf {time} geschätzt, mehr als {limit}',
      noEstimate: 'die Dauer in Hoch lässt sich auf diesem Computer nicht schätzen',
      limits: 'Hoch überschreitet die Grenzen dieses Computers',
      memory: 'mit dem Speicherbudget liefe Hoch nicht ohne eine gröbere Punktwolke',
      storage: 'der freie Speicherplatz reicht nicht für Hoch',
    },
  },
  notice: {
    fillLeftOut: {
      title: 'Die Tiefenkarten wurden ohne Füllung gespeichert',
      message:
        '„Überbelichtete Flächen füllen“ passte nicht in den Arbeitsspeicher dieses Computers oder schlug fehl und wurde ausgelassen; das Protokoll nennt den Grund. Der nächste Lauf der Tiefenkarten versucht es erneut, mit den Karten wie sie sind.',
    },
    start: 'Starten',
    cpu: {
      title: 'Die Tiefenkarten werden auf dem Prozessor gerechnet',
      message:
        '{why, select, off {Die Grafikkarte ist abgeschaltet (Einstellungen, Tab Rechnen).} no_gpu {Dieser Browser bietet keine Grafikkarte zum Rechnen.} gpu_too_small {Die Grafikkarte ist für diese Karten zu klein.} gpu_failed {Die Grafikkarte hat beim Ausprobieren einen Fehler gemeldet.} cpu_faster {Der Prozessor ist für diese Karten schneller als diese Grafikkarte.} equal_rates {Der Prozessor ist für diese Karten so schnell wie diese Grafikkarte.} ram_limit {Die fertigen Karten sind für die Grafikkarte zu groß.} only_rate {Die Grafikkarte ist mit einem kleinen Test nicht in der Zeitgrenze fertig geworden.} forced {Der Prozessor wurde unter Debug, Flags gewählt.} other {Die Grafikkarte kann diese Karten nicht rechnen.}} ' +
        'Methode: {method, select, full {Full} other {Fast}}. ' +
        '{known, select, yes {Geschätzte Dauer des Abgleichs: {time}.} other {Wie lange der Abgleich hier dauert, ist noch nicht bekannt. Bei einem längeren Lauf wird die Restzeit nach den ersten Karten angezeigt.}}' +
        '{method, select, full {} other { Für die Methode Full, die auf dem Prozessor viel länger dauert, stellen Sie unter Tiefenkarten rechnen die Methode auf Full.}}',
    },
    onlyGpu: {
      title: 'Die Tiefenkarten gehen auf der Grafikkarte weiter',
      message:
        'Die fertigen Karten sind in diesem Speicherbudget für den Prozessor zu groß. Methode: {method, select, full {Full} other {Fast}}. ' +
        '{known, select, yes {Geschätzte Dauer des Abgleichs: {time}.} other {Wie lange der Abgleich hier dauert, ist noch nicht bekannt. Bei einem längeren Lauf wird die Restzeit nach den ersten Karten angezeigt.}}',
    },
    long: {
      title: 'Die Tiefenkarten werden lange dauern',
      message:
        'Der Abgleich der Tiefenkarten mit der Methode Full wird auf der Grafikkarte {time} dauern. Für die Methode Fast stellen Sie unter Tiefenkarten rechnen die Methode auf Fast. Mit Auto rechnet der Lauf mit Full.',
    },
    unknown: {
      title: 'Die Dauer der Tiefenkarten ist noch nicht bekannt',
      message:
        'Wie lange der Abgleich mit der Methode Full auf dieser Grafikkarte dauert, ist noch nicht bekannt. Bei einem längeren Lauf wird die Restzeit nach den ersten Karten angezeigt. Für die Methode Fast stellen Sie unter Tiefenkarten rechnen die Methode auf Fast. Mit Auto rechnet der Lauf mit Full.',
    },
  },
  cannotContinue: {
    title: 'Der angehaltene Lauf kann nicht fortgesetzt werden',
    sizes:
      'Seine fertigen Tiefenkarten haben verschiedene Größen und passen nicht zusammen. Verwerfen Sie den angehaltenen Lauf und rechnen Sie die Tiefenkarten neu. Es wurde nichts geändert.',
  },
  keep: {
    off: 'Aus: Jede Tiefenkarte wird neu gerechnet.',
    none: 'Keine gespeicherte Tiefenkarte kann behalten werden (noch keine, oder ihre Kameras oder Einstellungen haben sich geändert): Alle {n, number} werden gerechnet.',
    all: '{n, plural, one {Die gespeicherte Tiefenkarte wird} other {Alle # gespeicherten Tiefenkarten werden}} behalten: Kameras und Einstellungen sind unverändert, also wird keine Tiefenkarte neu gerechnet.',
    some:
      '{kept, number} von {n, plural, one {# Tiefenkarte} other {# Tiefenkarten}} werden behalten (Kamera und Einstellungen unverändert); ' +
      '{computed, plural, one {# Karte wird} other {# Karten werden}} gerechnet, und die Prüfung zwischen Ansichten läuft über alle.',
  },
  effect: {
    noModel: 'Zuerst das Sparse-Modell rechnen: Für jedes orientierte Bild wird eine Tiefenkarte gerechnet.',
    how: {
      fixed: 'hier festgelegt',
      ultra: '{label}: die Größe der Originale',
      fraction: '{label}: {fraction} des größten Originals, {px, number} px',
    },
    fraction: { low: '⅛', medium: '¼', high: '½' },
    bestK: 'die besten {k, number}',
    betterHalf: 'die bessere Hälfte davon (1–4)',
    resolution:
      '{n, plural, one {# Tiefenkarte} other {# Tiefenkarten}}, eine je orientiertem Bild, mit bis zu {px, number} px an der langen ' +
      'Seite ({how}). Jede wird mit bis zu {sources, plural, one {# Nachbarbild} other {# Nachbarbildern}} verglichen, die die meisten ' +
      'Verknüpfungspunkte teilen; je Pixel werden {k} gemittelt. Passt das nicht in das Speicherbudget (Einstellungen, Tab Rechnen), ' +
      'arbeitet der Lauf mit der größten Auflösung, die passt, und meldet das.',
    full: 'Methode Full{auto, select, yes { (auto, mit GPU)} other {}}: ACMH-Ansichtenauswahl, dann ein Durchgang mit planaren Priors über texturlose Flächen, dann einer, der jede Karte mit ihren Nachbarn in Einklang bringt.',
    fast: 'Methode Fast{auto, select, yes { (auto, auf dem Prozessor)} other {}}: best-K-Ansichtenauswahl, ein Durchgang.',
    patchMatch:
      'Ein Korrelationsfenster von {d}×{d} px; {sweeps, plural, one {# Ausbreitungsdurchlauf} other {# Ausbreitungsdurchläufe}} auf der feinsten Ebene, ' +
      'mehr auf den gröberen. {method}',
    speckle: {
      on: 'Pixel, die mehr als {tol, number} % vom Median der Tiefe um sie herum abweichen, werden verworfen und die übrigen zu ihm geglättet, Karte für Karte.',
      off: 'Aus: Jede Tiefenkarte geht weiter, wie PatchMatch sie gelassen hat.',
    },
    autoViews: ' (auto für {scene, select, object {eine Objektaufnahme} other {ein Luftbild- / Kartierungsprojekt}})',
    angle: ', unter mindestens {deg, number}° gesehen,',
    twoPhoto:
      '{mode, select, all { Wo nur zwei Fotos den Boden sehen, reicht das andere.} joined { Wo nur zwei Fotos den Boden sehen, reicht das andere neben Boden, den mehr Fotos bestätigen.} none { Boden, den nur zwei Fotos sehen, wird verworfen.} other {}}',
    fill: ' Überbelichtete Flächen ohne Tiefe werden danach aus den Tiefen ringsum gefüllt.',
    crossView: {
      on:
        'Ein Pixel bleibt nur, wenn mindestens {views, plural, one {# andere Ansicht{auto}} other {# andere Ansichten{auto}}} seine Tiefe auf ' +
        '{cost, number} px{angle} bestätigen und sein Match eine NCC von {ncc, number} oder mehr erreicht.{twoPhoto}{fill} Läuft, sobald alle Karten vorliegen.',
      off: 'Aus: Kein Pixel wird gegen andere Ansichten geprüft, sodass Sprenkel von Himmel und Vegetation in die dichte Punktwolke gelangen.',
    },
  },
  short: {
    noModel: 'kein Sparse-Modell',
    resolution: '{px, number} px · {sources, plural, one {# Ansicht} other {# Ansichten}}',
    patchMatch:
      '{d}×{d} · {sweeps, plural, one {# Durchlauf} other {# Durchläufe}} · {full, select, yes {Full} other {Fast}}',
    speckle: 'Median {tol, number} %',
    crossView: '≥ {views, plural, one {# Ansicht stimmt} other {# Ansichten stimmen}} zu',
  },
}
