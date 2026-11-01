/*
 * Exécutable « node » pour Android, construit autour de libnode.so (nodejs-mobile).
 *
 * Android n'autorise l'exécution que des fichiers installés avec l'APK (dossier des bibliothèques
 * natives). Ce binaire y est donc empaqueté sous le nom libnodebin.so, et l'app crée dans ses données
 * des liens symboliques node, npm, npx et dnsh qui pointent dessus. Comme busybox, il choisit son
 * comportement selon le nom sous lequel il est appelé (argv[0]) :
 *   node …  → node …
 *   npm …   → node $DROIDNODE_NPM_CLI …
 *   npx …   → node $DROIDNODE_NPX_CLI …
 *   dnsh …  → node $DROIDNODE_SH_JS …   (shell qui rend node_modules/.bin utilisable)
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* int node::Start(int argc, char** argv) — exporté par libnode.so */
extern int _ZN4node5StartEiPPc(int argc, char **argv);

static const char *base(const char *p) {
  const char *s = strrchr(p, '/');
  return s ? s + 1 : p;
}

int main(int argc, char **argv) {
  const char *name = base(argv[0]);
  const char *script = NULL;
  if (strcmp(name, "npm") == 0) script = getenv("DROIDNODE_NPM_CLI");
  else if (strcmp(name, "npx") == 0) script = getenv("DROIDNODE_NPX_CLI");
  else if (strcmp(name, "dnsh") == 0) script = getenv("DROIDNODE_SH_JS");

  if (script == NULL) {
    if (strcmp(name, "npm") == 0 || strcmp(name, "npx") == 0 || strcmp(name, "dnsh") == 0) {
      fprintf(stderr, "%s : variable d'environnement manquante (lancé hors de DroidNode ?)\n", name);
      return 127;
    }
    return _ZN4node5StartEiPPc(argc, argv);
  }

  /* node <script> <arguments…> ; libnode réutilise argv : on construit un bloc contigu comme le noyau. */
  size_t total = strlen("node") + 1 + strlen(script) + 1;
  for (int i = 1; i < argc; i++) total += strlen(argv[i]) + 1;
  char *buf = malloc(total);
  char **nargv = malloc(sizeof(char *) * (argc + 2));
  if (!buf || !nargv) return 1;
  char *p = buf;
  const char *parts0[2] = { "node", script };
  int n = 0;
  for (int i = 0; i < 2; i++) { nargv[n++] = p; strcpy(p, parts0[i]); p += strlen(parts0[i]) + 1; }
  for (int i = 1; i < argc; i++) { nargv[n++] = p; strcpy(p, argv[i]); p += strlen(argv[i]) + 1; }
  nargv[n] = NULL;
  return _ZN4node5StartEiPPc(n, nargv);
}
