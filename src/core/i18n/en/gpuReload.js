// A second lost GPU device soon after another: the page loaded again, or the run gone on
// on the processor (stores/gpuReload.js).
export default {
  title: 'The page was loaded again after a graphics card failure',
  continues:
    'The graphics card failed twice. The stopped run ({stage}) goes on where it stopped.{workflow, select, yes { These steps of the workflow did not run: {steps}.} other {}}{gpu, select, no { The browser does not give the graphics card back yet, so the run is on the processor, which takes longer. To use the graphics card, press Cancel, reload the page yourself and continue the run.} other {}}',
  toCpuTitle: '{stage}: now on the processor',
  toCpu:
    'The graphics card failed twice, so the step goes on on the processor, which takes longer. The progress window shows the time left.{depth, select, yes { Cancel keeps the depth maps already made, and a continued run can use the graphics card again. A change to the method Fast starts from zero.} other {}}',
}
