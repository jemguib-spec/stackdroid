/*
 * Lanceur « node » pour Android (libnodebin.so).
 *
 * Le vrai Node.js (compilé pour Android par le projet Termux, voir scripts/termux-node.py) est
 * empaqueté dans le dossier des bibliothèques natives sous le nom libnodeexe.so, avec ses
 * bibliothèques. L'app crée dans ses données des liens node, npm, npx et dnsh vers ce lanceur qui,
 * comme busybox, choisit son rôle selon le nom sous lequel il est appelé (argv[0]) :
 *   node …  → libnodeexe.so …
 *   npm …   → libnodeexe.so $DROIDNODE_NPM_CLI …
 *   npx …   → libnodeexe.so $DROIDNODE_NPX_CLI …
 *   dnsh …  → libnodeexe.so $DROIDNODE_SH_JS …   (shell qui rend node_modules/.bin utilisable)
 */
#define _GNU_SOURCE
#include <errno.h>
#include <limits.h>
#include <sched.h>
#include <sys/prctl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static const char *base(const char *p) {
  const char *s = strrchr(p, '/');
  return s ? s + 1 : p;
}

int main(int argc, char **argv) {
  const char *name = base(argv[0]);
  const char *script = NULL;
  int wrapper = strcmp(name, "npm") == 0 || strcmp(name, "npx") == 0 || strcmp(name, "dnsh") == 0;
  if (strcmp(name, "npm") == 0) script = getenv("DROIDNODE_NPM_CLI");
  else if (strcmp(name, "npx") == 0) script = getenv("DROIDNODE_NPX_CLI");
  else if (strcmp(name, "dnsh") == 0) script = getenv("DROIDNODE_SH_JS");
  if (wrapper && script == NULL) {
    fprintf(stderr, "%s : variable d'environnement manquante (lancé hors de StackDroid ?)\n", name);
    return 127;
  }

  /* dossier des bibliothèques natives = dossier de ce lanceur */
  char dir[PATH_MAX];
  ssize_t len = readlink("/proc/self/exe", dir, sizeof(dir) - 1);
  if (len <= 0) { perror("readlink /proc/self/exe"); return 127; }
  dir[len] = '\0';
  char *slash = strrchr(dir, '/');
  if (slash) *slash = '\0';

  char exe[PATH_MAX];
  snprintf(exe, sizeof(exe), "%s/libnodeexe.so", dir);

  /*
   * Android met les apps en arrière-plan au ralenti : « timer slack » de 50 ms (chaque réveil de la
   * boucle d'événements, chaque poll() peut attendre jusqu'à 50 ms de plus) et cœurs lents seulement.
   * Ces réglages sont hérités par node, ses enfants et PostgreSQL : on remet le délai normal de Linux
   * (50 µs) et on demande tous les cœurs (accepté si Android ne l'interdit pas).
   */
  prctl(PR_SET_TIMERSLACK, 50000UL, 0, 0, 0);
  cpu_set_t all;
  CPU_ZERO(&all);
  long ncpu = sysconf(_SC_NPROCESSORS_CONF);
  for (long c = 0; c < ncpu && c < CPU_SETSIZE; c++) CPU_SET(c, &all);
  sched_setaffinity(0, sizeof(all), &all);

  /* les bibliothèques de node sont à côté de lui */
  const char *ld = getenv("LD_LIBRARY_PATH");
  if (ld == NULL || strstr(ld, dir) == NULL) {
    char *v = malloc(strlen(dir) + (ld ? strlen(ld) + 1 : 0) + 1);
    if (v) { strcpy(v, dir); if (ld && *ld) { strcat(v, ":"); strcat(v, ld); } setenv("LD_LIBRARY_PATH", v, 1); }
  }

  char **nargv = malloc(sizeof(char *) * (argc + 2));
  if (!nargv) return 127;
  int n = 0;
  nargv[n++] = "node";
  if (script) nargv[n++] = (char *)script;
  for (int i = 1; i < argc; i++) nargv[n++] = argv[i];
  nargv[n] = NULL;
  execv(exe, nargv);
  fprintf(stderr, "Impossible de lancer %s : %s\n", exe, strerror(errno));
  return 127;
}
