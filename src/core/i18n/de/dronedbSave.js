// In DroneDB speichern und Projekt öffnen (Hub-Build).
export default {
  title: 'In DroneDB speichern',
  noDataset:
    'Dieses Projekt gehört zu keinem DroneDB-Datensatz. Starten Sie es aus einem Datensatz in DroneDB, um es dort zu speichern.',
  measuring: 'Das Projekt wird vermessen…',
  folder: 'Ordner im Datensatz',
  fileName: 'Dateiname',
  depthmaps: 'Tiefenkarten mitspeichern',
  depthmapsHint: 'Der größte Teil eines Projekts. Ohne sie berechnet WebSfM sie neu, wenn ein Schritt sie braucht.',
  sizeWithout: 'Datei ohne Tiefenkarten: {size}',
  sizeWith: 'Datei mit Tiefenkarten: {size}',
  quota: {
    short: 'Die Organisation hat {free} frei, die Datei ist {size} groß: Der Upload kann abgelehnt werden.',
    free: 'Freier Speicher: {free}',
    unlimited: 'Der Speicher der Organisation ist nicht begrenzt.',
    unknown: 'Der freie Speicher der Organisation ist nicht bekannt.',
  },
  gcp: {
    write:
      'Auch gcp_list.txt schreiben ({points, plural, one {# Punkt} other {# Punkte}}, {marks, plural, one {# Markierung} other {# Markierungen}})',
    hint: 'Die GCP-Markierungen, als {file} neben der Projektdatei.',
    sameName:
      'gcp_list.txt kann nicht geschrieben werden: Diese markierten Fotos haben denselben Dateinamen, und mehr hält das Format nicht fest: {photos}',
    unsupportedCrs: 'gcp_list.txt kann für das Koordinatensystem dieses Projekts nicht geschrieben werden.',
  },
  problem: {
    invalidName:
      'Geben Sie einen Ordner und einen Dateinamen ohne „..“, leere Namen oder umgekehrte Schrägstriche ein.',
    nameTaken: 'Eine Datei mit diesem Namen gibt es schon. Verwenden Sie einen neuen Namen.',
  },
  save: 'Speichern',
  preparing: 'Die Datei wird vorbereitet: {done, number} von {total, number}',
  saveAgain: 'Erneut speichern',
  uploading: 'Warten Sie das Ende des Uploads ab oder brechen Sie ihn ab',
  question: {
    exists: 'Diese Dateien sind schon im Datensatz:',
    replace: 'Ersetzen',
    newName: 'Neuer Name',
  },
  missing:
    'Die Projektdatei ist nicht mehr im Datensatz. Speichern Sie sie unter demselben oder einem neuen Namen. Sonst wird nichts ersetzt.',
  conflict:
    'Ein anderer Benutzer oder Tab hat die Projektdatei im Datensatz geändert. Ihr Projekt ist unverändert, und nichts wurde geschrieben. Speichern Sie es unter einem neuen Namen.',
  done: 'Das Projekt ist im Datensatz gespeichert.',
  openFolder: 'Ordner in DroneDB öffnen',
  unreadable: 'Die Projektdatei konnte in diesem Browser nicht gelesen werden: {message}',
  unconfirmed:
    'Die Antwort des Servers ging verloren. Die Datei im Datensatz hat die Größe dieses Speicherns und ist neuer, das Speichern wurde also wahrscheinlich abgeschlossen. Öffnen Sie sie zur Sicherheit erneut aus DroneDB, oder speichern Sie unter einem neuen Namen.',
  openAgain: 'Erneut aus DroneDB öffnen',
  state: {
    notSaved: {
      label: 'Nicht gespeichert',
      title: 'Dieses Projekt ist noch nicht in seinem DroneDB-Datensatz gespeichert',
    },
    saved: { label: 'Gespeichert', title: 'Der Datensatz enthält das Projekt so, wie es hier ist' },
    changed: { label: 'Geändert', title: 'Änderungen seit dem letzten Speichern sind nicht im Datensatz' },
    conflict: {
      label: 'Konflikt',
      title: 'Die Datei im Datensatz wurde von jemand anderem geändert: unter einem neuen Namen speichern',
    },
  },
  open: {
    title: 'Projekt wird geöffnet',
    phase: { reading: 'Die Projektdatei wird gelesen…', unpacking: 'Das Projekt wird heruntergeladen…' },
    waiting: 'Keine Antwort vom Server. Der Download geht weiter, sobald er wieder da ist…',
    cancelled: 'Das Öffnen wurde abgebrochen.',
    occupied:
      'Im Ordner des Projekts liegt Ihre Datei „{file}“, die so heißt wie eine Datei, die das Projekt braucht. Nichts wurde geändert. Verschieben Sie sie oder benennen Sie sie um, und versuchen Sie es dann erneut.',
    missingFile: 'Die Projektdatei ist nicht mehr im Datensatz.',
    couldNotOpen: 'Das Projekt konnte nicht geöffnet werden.',
    newer:
      'Dieses Projekt wurde mit einer neueren Version von WebSfM gespeichert und kann mit dieser nicht geöffnet werden.',
    invalid: 'WebSfM kann diese Projektdatei nicht lesen: {detail}',
    noStorage:
      'Zu wenig Browserspeicher: Das Projekt braucht {needed}, frei sind {free}. Nichts wurde heruntergeladen.',
    tooLargeTitle: 'Großes Projekt',
    tooLarge:
      'Dieses Projekt ist größer als alles, was auf diesem Computer getestet wurde. {limits} Sie können es öffnen und ansehen, aber manche Schritte laufen vielleicht nicht.',
    limit: {
      photos: '{value, number} Fotos (getestet bis {max, number}).',
      pixels: '{value, number} Arbeits-Megapixel (getestet bis {max, number}).',
      detail:
        'Detailstufe {value, select, low {Niedrig} medium {Mittel} high {Hoch} ultra {Ultra} other {{value}}} (getestet bis {max, select, low {Niedrig} medium {Mittel} high {Hoch} ultra {Ultra} other {{max}}}).',
    },
    openAnyway: 'Trotzdem öffnen',
    localTitle: 'Eine lokale Kopie hat Änderungen',
    localMessage:
      '„{name}“ ist in diesem Browser mit Änderungen, die nicht im Datensatz sind. Lokale Kopie: {local}. Kopie im Datensatz: {dataset}.',
    continueLocal: 'Lokale Kopie weiterführen',
    replaceLocal: 'Durch die Kopie im Datensatz ersetzen',
  },
  photos: {
    title: 'Fotos aus dem Datensatz',
    retry: 'Wiederholen',
    progress: '{done, number} von {total, number} Fotos, {size}',
    without: '{n, plural, one {# Foto ist} other {# Fotos sind}} ohne Bilddaten:',
    reason: {
      missing: 'nicht mehr im Datensatz.',
      changed: 'im Datensatz geändert.',
      failed: 'nicht heruntergeladen.',
    },
  },
}
