// Ein Projekt, das diese Version nicht öffnet (core/projectFormat.js).
export default {
  unknown:
    'Dieses Projekt stammt aus einer anderen Version von WebSfM (Projektformat {format}), und diese Version kann es nicht lesen. Es wurde nicht geändert.',
  newerApp:
    'Dieses Projekt wurde mit WebSfM {newest} geöffnet, das neuer ist als diese Version ({current}); beim Speichern hier ginge verloren, was {newest} hinzugefügt hat. Laden Sie die Seite neu, um die neueste Version zu erhalten.',
  newerAppPinned:
    'Dieses Projekt wurde mit WebSfM {newest} geöffnet, das neuer ist als diese Version ({current}); beim Speichern hier ginge verloren, was {newest} hinzugefügt hat. Öffnen Sie es in der neuesten Version (die Website ohne /v/… in der Adresse); um mit dieser Version zu arbeiten, beginnen Sie ein neues Projekt mit denselben Bildern.',
  dialog: {
    title: 'Projekt aus einer anderen Version',
    message:
      'Dieses Projekt stammt aus einer anderen Version von WebSfM (Projektformat {format}), und diese Version kann es nicht lesen. Es wurde nicht geändert. Sie können mit denselben Fotos ein neues Projekt beginnen oder dieses löschen.',
    startAgain: 'Mit den Fotos neu beginnen',
    delete: 'Projekt löschen',
    deleteTitle: 'Projekt löschen?',
    deleteMessage: '„{name}“ mit Fotos und Ergebnissen löschen? Das lässt sich nicht rückgängig machen.',
  },
  noPhotos: 'Das Projekt hat keine Fotos, mit denen neu begonnen werden kann',
}
