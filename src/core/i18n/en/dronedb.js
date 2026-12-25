// Projects that come from a DroneDB dataset: the start from the Hub, the photos, the
// session and the notices about them. ICU MessageFormat, as in common.js.
export default {
  signIn: 'Sign in to DroneDB',
  notYours: 'This project belongs to another user, or nobody is signed in',
  screen: {
    hub: 'Open DroneDB',
    withoutIt: 'Open WebSfM without it',
    retry: 'Try again',
    projectKept: 'The open project is kept, and what is running goes on.',
    missing: {
      title: 'Start again from the Hub',
      message: 'There is nothing to open at this address. Select the photos in DroneDB and start again.',
    },
    expired: {
      title: 'Start again from the Hub',
      message: 'This start is more than 10 minutes old. Select the photos in DroneDB and start again.',
    },
    invalid: {
      title: 'Start again from the Hub',
      message: 'What DroneDB handed over cannot be read. Select the photos in DroneDB and start again.',
    },
    version: {
      title: 'Start again from the Hub',
      message: 'DroneDB and WebSfM are of different versions. Reload DroneDB and start again.',
    },
    otherUser: {
      title: 'Another user',
      message: 'This was started by another user. Sign in as that user, or start again from the Hub.',
    },
    signedOut: {
      title: 'Sign in first',
      message: 'Your projects are shown while you are signed in to DroneDB. Sign in, then come back to this tab.',
    },
    storage: {
      title: 'No storage',
      message:
        'This browser does not let the site keep data (a private window, or blocked or full storage). ' +
        'Allow it and reload this page.',
    },
    elsewhere: {
      title: 'Open in another tab',
      message:
        'Another tab of this browser opened this start from DroneDB first. Continue there, or close that tab and ' +
        'try again.',
    },
    createFailed: {
      title: 'No project yet',
      message: 'The project could not be created. The photos are still in the dataset.',
    },
    projectFailed: {
      title: 'The project was not opened',
      message: 'The project file in the dataset could not be opened.',
    },
  },
  folder: {
    title: 'Keep the project in a folder?',
    message:
      'The photos are {size}, and the results take several times that. The browser may clear its own ' +
      'storage; a folder on your disk is safer.',
    projectMessage:
      'The project with its photos is {size}. The browser may clear its own storage; a folder on your disk is safer.',
    noRoom:
      'The project with its photos is {size}, and the browser has {free} free. Keep it in a folder on your disk ' +
      'to open it.',
    choose: 'Choose folder…',
    browser: 'Keep in browser',
    keeps: '“{name}” keeps its files in the folder “{folder}” on this computer.',
    deleted:
      'If you deleted the folder, use the copy in the dataset. This project then leaves your list; what is ' +
      'still in the folder stays there.',
    useDataset: 'Use dataset copy',
    failed: 'That did not work: {reason}.',
  },
  interrupted: {
    title: 'Open the project again?',
    message: '“{name}” did not finish opening the last time: the page was reloaded or closed, or it stopped.',
    open: 'Open again',
    list: 'Show my projects',
  },
  download: {
    title: 'Photos from the dataset',
    phase: {
      downloading: 'Downloading…',
      adding: 'Adding to the project…',
      failed: 'Some files did not arrive.',
    },
    photos: '{done, number} of {total, number} photos',
    bytes: '{done} of {total}',
    throttled: 'The server asks to wait. The download continues by itself.',
    failed: '{n, plural, one {# file failed} other {# files failed}}',
    more: '… and {n, number} more',
    notSaved: 'could not be saved in the project',
    retry: 'Retry',
    skip: 'Go on without them',
    pause: 'Pause',
  },
  banner: {
    expired: 'Your DroneDB session has ended. Requests wait until you sign in again.',
    continue: 'Continue',
    paused: '{n, plural, one {# photo is} other {# photos are}} still in the dataset.',
    resume: 'Continue download',
    crs:
      'Coordinate system: {name}, {source, select, gcps {from the ground control list} ' +
      'other {from the GPS of the photos}}. You can change it in Project Settings.',
    durable: 'The browser may delete this project when the disk is full. Save it to DroneDB, or use a folder.',
    dismiss: 'Dismiss',
  },
  pixels:
    '{n, plural, one {# photo has} other {# photos have}} no pixels here ({names}). Disable them ' +
    '(right-click in the image list) to run without them.',
  pendingMarks: '{n, plural, one {# mark waits} other {# marks wait}} for a photo…',
  picker: {
    saved: 'Saved to the dataset {date}',
    notSaved: 'Not saved to the dataset',
    changed: 'Changes not saved to the dataset{date, select, none {} other {, last saved {date}}}',
    conflict: 'The file in the dataset changed{date, select, none {} other {, last saved {date}}}',
    deleteTitle: 'Delete local copy',
    deleteUnsaved: '"{name}" has work that is not in the dataset {dataset}. Deleting the local copy loses it for good.',
    deleteCopy: 'Delete the local copy of "{name}"? What is in the dataset {dataset} stays.',
    delete: 'Delete',
  },
}
