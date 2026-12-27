// A project that this version does not open (core/projectFormat.js).
export default {
  unknown:
    'This project comes from another version of WebSfM (project format {format}), and this version cannot read it. It was not changed.',
  newerApp:
    'This project was opened in WebSfM {newest}, which is newer than this version ({current}); saving it here could lose what {newest} added. Reload the page to get the newest version.',
  newerAppPinned:
    'This project was opened in WebSfM {newest}, which is newer than this version ({current}); saving it here could lose what {newest} added. Open it in the newest version (the site without /v/… in its address); to work in this version, start a new project from the same images.',
  dialog: {
    title: 'Project from another version',
    message:
      'This project comes from another version of WebSfM (project format {format}), and this version cannot read it. It was not changed. You can start a new project from the same photos, or delete this one.',
    startAgain: 'Start again from the photos',
    delete: 'Delete project',
  },
  noPhotos: 'The project has no photos to start again from',
  photosLeftOut:
    '{n, plural, one {# photo could not be read and was left out} other {# photos could not be read and were left out}}',
  photosNotCopied:
    '{n, plural, one {# photo could not be copied into the new project: free storage and start again} other {# photos could not be copied into the new project: free storage and start again}}',
}
