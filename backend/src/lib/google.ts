// Only the Google APIs this app uses (Gmail + OAuth sign-in).
// `import { google } from "googleapis"` loads the type definitions of every
// Google API — about 3.4 million lines, 84% of everything the compiler reads —
// which pushed the TypeScript build past 2 GB of memory and made the Render
// build fail ("JavaScript heap out of memory"). Same functions, same runtime
// behaviour, just without the hundreds of unused APIs.
import { gmail, auth } from "googleapis/build/src/apis/gmail";
import { oauth2 } from "googleapis/build/src/apis/oauth2";

export const google = { auth, gmail, oauth2 };
