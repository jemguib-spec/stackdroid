/*
 * Lanceur « node » pour l'app Android autonome.
 * nodejs-mobile fournit Node.js sous forme de bibliothèque (libnode.so) ;
 * ce petit exécutable la charge et appelle node::Start(argc, argv), ce qui donne
 * une vraie commande « node » utilisable par le démon, npm et les scripts des apps.
 * Il est empaqueté sous le nom libdnode.so pour être installé dans le dossier
 * des bibliothèques natives de l'app (seul endroit exécutable sur Android récent).
 */
#include <dlfcn.h>
#include <libgen.h>
#include <limits.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

typedef int (*node_start_fn)(int, char **);

int main(int argc, char **argv) {
  char exe[PATH_MAX];
  ssize_t n = readlink("/proc/self/exe", exe, sizeof(exe) - 1);
  if (n <= 0) { perror("dnode: readlink"); return 127; }
  exe[n] = '\0';
  char *dir = dirname(exe);

  char lib[PATH_MAX];
  snprintf(lib, sizeof(lib), "%s/libc++_shared.so", dir);
  dlopen(lib, RTLD_NOW | RTLD_GLOBAL); /* dépendance de libnode.so */

  snprintf(lib, sizeof(lib), "%s/libnode.so", dir);
  void *h = dlopen(lib, RTLD_NOW | RTLD_GLOBAL);
  if (!h) { fprintf(stderr, "dnode: %s\n", dlerror()); return 127; }

  node_start_fn start = (node_start_fn)dlsym(h, "_ZN4node5StartEiPPc"); /* node::Start(int, char**) */
  if (!start) { fprintf(stderr, "dnode: node::Start introuvable\n"); return 127; }
  return start(argc, argv);
}
