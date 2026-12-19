export function roomCount(name) {
  return /^showers?$/i.test(String(name).trim()) ? 4 : 1;
}
