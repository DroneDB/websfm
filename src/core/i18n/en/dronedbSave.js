// Save to DroneDB and Open project (Hub build). ICU MessageFormat, as in common.js.
export default {
  title: 'Save to DroneDB',
  noDataset: 'This project does not belong to a DroneDB dataset. Start it from a dataset in DroneDB to save it there.',
  measuring: 'Measuring the project…',
  folder: 'Folder in the dataset',
  fileName: 'File name',
  depthmaps: 'Include the depth maps',
  depthmapsHint: 'The largest part of a project. Without them WebSfM calculates them again when a step needs them.',
  sizeWithout: 'File without depth maps: {size}',
  sizeWith: 'File with depth maps: {size}',
  quota: {
    short: 'The organization has {free} free and the file is {size}: the upload can be refused.',
    free: 'Free storage: {free}',
    unlimited: 'The storage of the organization has no limit.',
    unknown: 'The free storage of the organization is not known.',
  },
  gcp: {
    write:
      'Also write gcp_list.txt ({points, plural, one {# point} other {# points}}, {marks, plural, one {# mark} other {# marks}})',
    hint: 'The GCP marks, written as {file} beside the project file.',
    sameName:
      'gcp_list.txt cannot be written: these photos with marks have the same file name, which is all the format holds: {photos}',
    unsupportedCrs: 'gcp_list.txt cannot be written for the coordinate system of this project.',
  },
  problem: {
    invalidName: 'Type a folder and a file name without "..", empty names or backslashes.',
    nameTaken: 'A file of this name is there already. Use a new name.',
  },
  save: 'Save',
  preparing: 'Preparing the file: {done, number} of {total, number}',
  saveAgain: 'Save it again',
  uploading: 'Wait for the upload to finish, or cancel it',
  question: {
    exists: 'These files are in the dataset already:',
    replace: 'Replace',
    newName: 'New name',
  },
  missing:
    'The project file is no longer in the dataset. Save it again under the same name, or choose a new name. Nothing else is replaced.',
  conflict:
    'A different user or tab changed the project file in the dataset. Your project is unchanged and nothing was written. Save it under a new name.',
  done: 'The project is saved in the dataset.',
  openFolder: 'Open the folder in DroneDB',
  unreadable: 'The project file could not be read in this browser: {message}',
  unconfirmed:
    'The answer of the server was lost. The file in the dataset has the size of this save and is newer, so the save probably completed. Open it again from DroneDB to be sure, or save under a new name.',
  openAgain: 'Open it again from DroneDB',
  state: {
    notSaved: { label: 'Not saved', title: 'This project is not saved in its DroneDB dataset yet' },
    saved: { label: 'Saved', title: 'The dataset holds this project as it is here' },
    changed: { label: 'Changed', title: 'Changes since the last save are not in the dataset' },
    conflict: {
      label: 'Conflict',
      title: 'The file in the dataset was changed by someone else: save under a new name',
    },
  },
  open: {
    title: 'Opening project',
    phase: { reading: 'Reading the project file…', unpacking: 'Downloading the project…' },
    waiting: 'No answer from the server. The download goes on when it is back…',
    cancelled: 'Opening was cancelled.',
    occupied:
      'The folder of the project holds your file "{file}", which has the name of a file the project needs. Nothing was changed. Move or rename it, then try again.',
    missingFile: 'The project file is no longer in the dataset.',
    couldNotOpen: 'The project could not be opened.',
    newer: 'This project was saved by a newer version of WebSfM and cannot be opened by this one.',
    invalid: 'This is not a project file that WebSfM can read: {detail}',
    noStorage: 'Not enough browser storage: the project needs {needed} and {free} is free. Nothing was downloaded.',
    tooLargeTitle: 'Large project',
    tooLarge:
      'This project is larger than this computer was tested with. {limits} You can open it and look at it, but some steps may not run.',
    limit: {
      photos: '{value, number} photos (tested up to {max, number}).',
      pixels: '{value, number} working megapixels (tested up to {max, number}).',
      detail:
        'Detail {value, select, low {Low} medium {Medium} high {High} ultra {Ultra} other {{value}}} (tested up to {max, select, low {Low} medium {Medium} high {High} ultra {Ultra} other {{max}}}).',
    },
    openAnyway: 'Open anyway',
    localTitle: 'A local copy has changes',
    localMessage:
      '"{name}" is in this browser with changes that are not in the dataset. Local copy: {local}. Dataset copy: {dataset}.',
    continueLocal: 'Continue local copy',
    replaceLocal: 'Replace with dataset copy',
  },
  photos: {
    title: 'Photos from the dataset',
    retry: 'Retry',
    progress: '{done, number} of {total, number} photos, {size}',
    without: '{n, plural, one {# photo is} other {# photos are}} without pixels:',
    reason: {
      missing: 'no longer in the dataset.',
      changed: 'changed in the dataset.',
      failed: 'not downloaded.',
    },
  },
}
