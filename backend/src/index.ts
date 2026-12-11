import { createApp } from "./app.js";
import { parseEnvironment } from "./config/env.js";

const env = parseEnvironment(process.env);

const app = createApp();

app.listen(env.PORT, env.HOST, () => {
  console.log(
    `VetoBox backend running at http://${env.HOST}:${env.PORT}`,
  );
});