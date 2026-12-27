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
  },
  noPhotos: 'Das Projekt hat keine Fotos, mit denen neu begonnen werden kann',
  photosLeftOut:
    '{n, plural, one {# Foto konnte nicht gelesen werden und fehlt} other {# Fotos konnten nicht gelesen werden und fehlen}}',
  photosNotCopied:
    '{n, plural, one {# Foto konnte nicht in das neue Projekt kopiert werden: Speicher freigeben und erneut beginnen} other {# Fotos konnten nicht in das neue Projekt kopiert werden: Speicher freigeben und erneut beginnen}}',
}
