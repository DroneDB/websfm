// Find GCPs ▸ Mark on a map… (components/modals/georef/SearchAreaMapModal.vue).
import { HUB_BUILD } from '../../buildFlags.js'

export default {
  open: 'Mark on a map…',
  title: 'Mark the Search Area',
  intro: HUB_BUILD
    ? 'Show where the photos are: move the map there, or type coordinates, then click two opposite corners of the area on the map. The box becomes a polygon layer in Reference Data, the search area of Find GCPs.'
    : 'Show where the photos are: find the place, then click two opposite corners of the area on the map. The box ' +
      'becomes a polygon layer in Reference Data, the search area of Find GCPs and Sentinel-2.',
  find: {
    label: HUB_BUILD ? 'Coordinates' : 'Place or coordinates',
    placeholder: HUB_BUILD
      ? 'Latitude, longitude (52.0116, 4.3571)'
      : 'A place, or latitude, longitude (52.0116, 4.3571)',
    go: 'Find',
    asking: 'Searching OpenStreetMap…',
    none: 'No place called “{query}” found. Try a nearby town, or type coordinates.',
    failed: 'The place search failed: {why}. Type coordinates instead, or move the map by hand.',
    busy: 'Wait for the search to finish',
    empty: HUB_BUILD ? 'Type coordinates first' : 'Type a place or coordinates first',
  },
  basemap: { satellite: 'Satellite', map: 'Map' },
  box:
    'Box: {width, number, ::.#} × {height, number, ::.#} km, centred on {lat, number, ::.0000}° ' +
    '{ns, select, s {S} other {N}}, {lon, number, ::.0000}° {ew, select, w {W} other {E}}. Click two corners to ' +
    'draw it again.',
  drawHint: 'Click one corner of the area, then the opposite one. Drag to move the map.',
  note: HUB_BUILD
    ? 'Coordinates go straight to a box around them.'
    : 'Coordinates go straight to a box around them. A place name is looked up only when you press Find, and is sent ' +
      'to OpenStreetMap: {attribution}.',
  use: 'Use this area',
  disabled: { noBox: 'Draw a box on the map first' },
}
