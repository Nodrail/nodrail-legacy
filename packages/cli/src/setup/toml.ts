/** A TOML basic string. JSON's escapes are all valid TOML ones. */
export const tomlString = (text: string) => JSON.stringify(text);
