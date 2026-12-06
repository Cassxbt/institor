// Browser builds never carry keys: anything that asks for one fails loudly.
export const keys = () => ({})
export const keyOf = role => {
  throw new Error(`no keys in the browser (asked for ${role})`)
}
