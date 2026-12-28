// A step that leaves the GPU while it runs (core/leftGpu.js).
export default {
  cause: {
    'gpu-failed': 'The graphics card gave an error.',
    'gpu-errors': 'The graphics card failed repeatedly.',
    'device-lost': 'The browser lost the graphics card.',
    'gpu-check': "The graphics card's results did not match the processor's.",
    'shader': 'The browser could not compile the program for the graphics card.',
    'too-small': 'The graphics card is too small for this step.',
    'no-adapter': 'The graphics card is no longer available.',
    'cpu-faster': 'The processor matches faster than the graphics card on this computer.',
  },
  depth: {
    title: 'Depth maps moved to the processor',
    message:
      '{cause} The run goes on with the {method, select, full {Full} other {Fast}} method on the processor. ' +
      '{known, select, yes {Time left: {time}.} other {The time left is shown after the first map there.}} ' +
      '{returns, select, yes {It goes back to the graphics card as soon as the browser gives one. } other {}}' +
      'Cancel keeps the completed maps, and a continued run can use the graphics card again.' +
      '{method, select, full { Changing to the Fast method starts again from zero.} other {}}',
    backTitle: 'Depth maps back on the graphics card',
    back:
      'The graphics card is available again, so the run goes on there.' +
      '{known, select, yes { Time left: {time}.} other {}}',
  },
  match: {
    title: 'Matching moved to the processor',
    message:
      '{cause} The run goes on with the same matcher on the processor. ' +
      '{known, select, yes {Time left for these image pairs: {time}.} other {The time left is shown after the first image pairs there.}} ' +
      '{returns, select, yes {It goes back to the graphics card as soon as the browser gives one. } other {}}' +
      '{faster, select, yes {Cancel keeps the matched pairs.} other {Cancel keeps the matched pairs, and a continued run can use the graphics card again.}}',
    backTitle: 'Matching is back on the graphics card',
    back:
      'The graphics card is available again, so the run goes on there. ' +
      '{known, select, yes {Time left for these image pairs: {time}.} other {The time left is shown after the first image pairs there.}}',
  },
  texture: {
    title: 'The texture moved to the processor',
    message:
      '{cause} {again, select, yes {What each photo sees of the mesh is worked out again from the first photo, on the processor and with the same settings.} ' +
      'other {Where they differ, the processor works out what the photos see of the mesh, with the same settings.}} ' +
      '{known, select, yes {Time for this part: {time}.} other {The time for this part is shown after the first photos.}} ' +
      'Cancel keeps nothing of the texture.',
  },
  flexglue: {
    title: 'FlexGlue lost the graphics card',
    message:
      'FlexGlue runs only on the graphics card, which gives errors now, so it cannot go on on the processor. The image pairs from here on fail. ' +
      'Cancel keeps the matched pairs. Then load the page again and continue the run, or choose another matcher.',
  },
}
