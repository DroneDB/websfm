// The Hub build fetches no elevation model from another service.
const unavailable = () => Promise.reject(new Error('The Copernicus DEM is not part of this build'))

export const fetchCopernicusDem = unavailable
export const fetchCopernicusDemAround = unavailable
