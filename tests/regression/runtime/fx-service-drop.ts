/** True when a preset or readiness `noServices` leaves the service file `name` off the card. */
export const dropsService = (noServices: boolean | string[] | undefined, name: string): boolean =>
  noServices === true || (Array.isArray(noServices) && noServices.includes(name));
