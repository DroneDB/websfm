// Projekte aus einem DroneDB-Datensatz. Wie en/dronedb.js.
export default {
  signIn: 'Bei DroneDB anmelden',
  notYours: 'Dieses Projekt gehört einem anderen Benutzer, oder niemand ist angemeldet',
  screen: {
    hub: 'DroneDB öffnen',
    withoutIt: 'Nur WebSfM öffnen',
    retry: 'Erneut versuchen',
    projectKept: 'Das offene Projekt bleibt erhalten, und was läuft, läuft weiter.',
    missing: {
      title: 'Erneut aus dem Hub starten',
      message: 'Unter dieser Adresse gibt es nichts zu öffnen. Die Fotos in DroneDB auswählen und neu starten.',
    },
    expired: {
      title: 'Erneut aus dem Hub starten',
      message: 'Dieser Start ist älter als 10 Minuten. Die Fotos in DroneDB auswählen und neu starten.',
    },
    invalid: {
      title: 'Erneut aus dem Hub starten',
      message: 'Die Übergabe von DroneDB ist nicht lesbar. Die Fotos in DroneDB auswählen und neu starten.',
    },
    version: {
      title: 'Erneut aus dem Hub starten',
      message: 'DroneDB und WebSfM haben verschiedene Versionen. DroneDB neu laden und neu starten.',
    },
    otherUser: {
      title: 'Anderer Benutzer',
      message: 'Das hat ein anderer Benutzer gestartet. Als dieser anmelden oder neu aus dem Hub starten.',
    },
    signedOut: {
      title: 'Zuerst anmelden',
      message: 'Projekte werden gezeigt, solange man bei DroneDB angemeldet ist. Anmelden und hierher zurückkehren.',
    },
    storage: {
      title: 'Kein Speicher',
      message:
        'Dieser Browser lässt die Website keine Daten speichern (privates Fenster, gesperrter oder voller ' +
        'Speicher). Erlauben und die Seite neu laden.',
    },
    elsewhere: {
      title: 'In einem anderen Tab geöffnet',
      message:
        'Ein anderer Tab dieses Browsers hat diesen Start aus DroneDB schon geöffnet. Dort weiterarbeiten, oder ' +
        'jenen Tab schließen und es erneut versuchen.',
    },
    createFailed: {
      title: 'Noch kein Projekt',
      message: 'Das Projekt konnte nicht angelegt werden. Die Fotos sind weiterhin im Datensatz.',
    },
    projectFailed: {
      title: 'Das Projekt wurde nicht geöffnet',
      message: 'Die Projektdatei im Datensatz konnte nicht geöffnet werden.',
    },
  },
  folder: {
    title: 'Projekt in einem Ordner behalten?',
    message:
      'Die Fotos sind {size} groß, die Ergebnisse ein Mehrfaches davon. Der Browser kann seinen eigenen ' +
      'Speicher löschen; ein Ordner auf der Festplatte ist sicherer.',
    projectMessage:
      'Das Projekt ist mit seinen Fotos {size} groß. Der Browser kann seinen eigenen Speicher löschen; ein ' +
      'Ordner auf der Festplatte ist sicherer.',
    noRoom:
      'Das Projekt ist mit seinen Fotos {size} groß, im Browser sind {free} frei. In einem Ordner auf der ' +
      'Festplatte lässt es sich öffnen.',
    choose: 'Ordner wählen…',
    browser: 'Im Browser behalten',
    keeps: '„{name}“ speichert seine Dateien im Ordner „{folder}“ auf diesem Computer.',
    deleted:
      'Wenn Sie den Ordner gelöscht haben, nehmen Sie die Kopie im Datensatz. Dieses Projekt verschwindet dann ' +
      'aus Ihrer Liste; was noch im Ordner liegt, bleibt dort.',
    useDataset: 'Kopie im Datensatz verwenden',
    failed: 'Das hat nicht funktioniert: {reason}.',
  },
  interrupted: {
    title: 'Projekt erneut öffnen?',
    message:
      '„{name}“ wurde beim letzten Mal nicht fertig geöffnet: Die Seite wurde neu geladen oder geschlossen, ' +
      'oder sie blieb stehen.',
    open: 'Erneut öffnen',
    list: 'Meine Projekte zeigen',
  },
  download: {
    title: 'Fotos aus dem Datensatz',
    phase: {
      downloading: 'Wird heruntergeladen…',
      adding: 'Wird zum Projekt hinzugefügt…',
      failed: 'Einige Dateien sind nicht angekommen.',
    },
    photos: '{done, number} von {total, number} Fotos',
    bytes: '{done} von {total}',
    throttled: 'Der Server bittet zu warten. Der Download geht von selbst weiter.',
    failed: '{n, plural, one {# Datei fehlgeschlagen} other {# Dateien fehlgeschlagen}}',
    more: '… und {n, number} weitere',
    notSaved: 'konnte nicht im Projekt gespeichert werden',
    retry: 'Wiederholen',
    skip: 'Ohne sie weiter',
    pause: 'Anhalten',
  },
  banner: {
    expired: 'Die DroneDB-Sitzung ist beendet. Anfragen warten bis zur neuen Anmeldung.',
    continue: 'Weiter',
    paused: '{n, plural, one {# Foto ist} other {# Fotos sind}} noch im Datensatz.',
    resume: 'Download fortsetzen',
    crs:
      'Koordinatensystem: {name}, {source, select, gcps {aus der GCP-Liste} other {aus dem GPS der Fotos}}. ' +
      'In den Projekteinstellungen lässt es sich ändern.',
    durable: 'Der Browser kann dieses Projekt bei voller Festplatte löschen. In DroneDB speichern oder Ordner nutzen.',
    dismiss: 'Ausblenden',
  },
  pixels:
    '{n, plural, one {# Foto hat} other {# Fotos haben}} hier keine Pixel ({names}). Deaktivieren ' +
    '(Rechtsklick in der Bildliste), um ohne sie zu rechnen.',
  pendingMarks: '{n, plural, one {# Markierung wartet} other {# Markierungen warten}} auf ein Foto…',
  picker: {
    saved: 'Im Datensatz gespeichert {date}',
    notSaved: 'Nicht im Datensatz gespeichert',
    changed: 'Änderungen nicht im Datensatz gespeichert{date, select, none {} other {, zuletzt gespeichert {date}}}',
    conflict: 'Die Datei im Datensatz wurde geändert{date, select, none {} other {, zuletzt gespeichert {date}}}',
    deleteTitle: 'Lokale Kopie löschen',
    deleteUnsaved:
      '„{name}“ enthält Arbeit, die nicht im Datensatz {dataset} ist. Mit der lokalen Kopie geht sie verloren.',
    deleteCopy: 'Lokale Kopie von „{name}“ löschen? Was im Datensatz {dataset} ist, bleibt.',
    delete: 'Löschen',
  },
}
