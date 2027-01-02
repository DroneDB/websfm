export default {
  step: {
    detect: 'Features erkennen',
    match: 'Features zuordnen',
    sparse: 'Sparse-Modell',
    depth: 'Tiefenkarten',
    dense: 'Dichte Punktwolke',
    dem: 'DEM',
    ortho: 'Orthofoto',
    mesh: 'Mesh',
    texture: 'Textur',
    classify: 'Punktwolkenwerkzeug',
    points: 'Lesen der Punktwolke',
    reflectance: 'Reflektanzkarte',
    fiducials: 'Rahmenmarken erkennen',
    text: 'Text lesen',
  },
  toast: {
    reduced: '{step}: reduziertes Ergebnis',
    refused: '{step}: zu wenig Speicher',
    filesFull: '{step}: zu wenig Browserspeicher',
  },
  refused:
    '{step} wurde nicht gestartet: Der Schritt braucht etwa {need} Speicher, verfügbar sind {available}. {remedy}',
  stopped: '{step} wurde abgebrochen: Der Schritt braucht etwa {need} Speicher, verfügbar sind {available}. {remedy}',
  filesFull:
    'Die Fotos, die nicht in den Arbeitsspeicher passen, brauchen etwa {need} Browserspeicher für temporäre Dateien, {full, select, yes {und er ist voll} other {frei sind {free}}}{why, select, none {} other { ({why})}}. {remedy}',
  refusedOver: 'Der Schritt braucht etwa {need} Speicher, verfügbar sind {available}. {remedy}',
  reduced: '{change}, damit der Schritt in den Speicher passt: {need} nötig, {available} verfügbar.',
  reducedVram: '{change}, damit der Schritt in den Grafikspeicher passt: {need} nötig, {available} verfügbar.',
  reducedBuffer:
    '{change}, weil der Browser auf diesem Grafikprozessor keinen Puffer der nötigen Größe anlegt: {need} nötig, höchstens {available} möglich.',
  change: {
    depthSize: 'Die Tiefenkarten werden mit {px, number} px statt {asked, number} px berechnet',
    depthTiles: 'Jede Tiefenkarte wird in Kacheln berechnet, was sie leicht verändern kann',
    fusionCell:
      'Die dichte Punktwolke bekommt einen gröberen Punktabstand, das {scale}-Fache der Bodenauflösung statt des {asked}-Fachen',
    fusionStep: 'Die dichte Punktwolke liest je Seite der Tiefenkarten nur ein Pixel von {step, number}',
    demMean: 'Jede Zelle erhält den Mittelwert ihrer Punkte, nicht ihre obere Fläche oder den Median',
    demArea: 'Lücken im DEM bleiben leer',
    demSurvey: 'Das DEM füllt nur die von den Punkten umschlossenen Lücken, nicht das von den Fotos vermessene Gebiet',
    demPoints: 'Nur ein Teil der Punkte der Wolke wird gelesen',
    demSurface: 'Das Orthofoto liest eine gröbere Fassung des DEM',
    meshTiles:
      'Das Mesh wird in {n, number} Kacheln berechnet und weicht daher etwas von einem Mesh ab, das in einem Stück berechnet wird',
    meshDepth: 'Das Mesh wird in geringerer Qualität gebaut, Octree-Tiefe {depth, number} statt {asked, number}',
    meshFinish:
      'Das Mesh wird in geringerer Qualität gebaut, Octree-Tiefe {depth, number} statt {asked, number}: Zusammenfügen und Vereinfachen bräuchten mehr Speicher als vorhanden',
    meshLeaf:
      'Das Mesh wird in geringerer Qualität gebaut, mit {times, number}-mal so großen Octree-Blättern{finish, select, yes {: Zusammenfügen und Vereinfachen eines feineren bräuchten mehr Speicher als vorhanden} other {}}',
    texturePages: 'Die Textur verwendet {pages, plural, one {# Seite} other {# Seiten}} statt {asked, number}',
    cloudTiles:
      'Die Punktwolke wird in kleineren Kacheln verarbeitet, was das Ergebnis an den Kachelgrenzen leicht verändern kann',
    sparseGuided: 'Die geführte Track-Verlängerung entfällt',
  },
  remedy: {
    detect:
      'Erhöhen Sie das Speicherbudget (Einstellungen, Tab Rechnen), schalten Sie die Kachelung ein oder erkennen Sie in geringerer Auflösung.',
    budget:
      'Erhöhen Sie das Speicherbudget (Einstellungen, Tab Rechnen) oder entfernen Sie andere große Daten des Projekts.',
    depthContinue:
      'Erhöhen Sie das Speicherbudget (Einstellungen, Tab Rechnen), oder verwerfen Sie den angehaltenen Lauf und beginnen Sie mit einer kleineren Größe neu. Die fertigen Karten bleiben, und die Frage kommt beim Öffnen des Projekts wieder.',
    depth: 'Wählen Sie eine niedrigere Qualität oder erhöhen Sie das Speicherbudget (Einstellungen, Tab Rechnen).',
    dense:
      'Erhöhen Sie die Abtastschrittweite, setzen Sie eine Region, berechnen Sie Tiefenkarten in niedrigerer Qualität oder erhöhen Sie das Speicherbudget (Einstellungen, Tab Rechnen).',
    dem: 'Wählen Sie eine gröbere Zellgröße, setzen Sie eine Region oder erhöhen Sie das Speicherbudget (Einstellungen, Tab Rechnen).',
    ortho: 'Wählen Sie eine gröbere Zellgröße oder erhöhen Sie das Speicherbudget (Einstellungen, Tab Rechnen).',
    storage:
      'Geben Sie Speicherplatz frei, zum Beispiel durch Löschen eines Projekts, oder erhöhen Sie das Speicherbudget (Einstellungen, Tab Rechnen), damit weniger Fotos eine Datei brauchen.',
    mesh: 'Setzen Sie eine Region um einen Teil der Szene oder erhöhen Sie das Speicherbudget (Einstellungen, Tab Rechnen).',
    texture:
      'Dezimieren Sie das Mesh, verwenden Sie kleinere Seiten oder erhöhen Sie das Speicherbudget (Einstellungen, Tab Rechnen).',
    sparse:
      'Verwenden Sie weniger Fotos oder weniger Keypoints pro Foto oder erhöhen Sie das Speicherbudget (Einstellungen, Tab Rechnen).',
  },
}
