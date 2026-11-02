/*
 * dnpty : lance une commande dans un vrai pseudo-terminal (PTY) et relaie ses entrées et sorties,
 * pour le terminal interactif de StackDroid (Node.js ne sait pas ouvrir de PTY sans module natif).
 *
 *   dnpty COLONNES LIGNES COMMANDE [ARGUMENTS...]
 *
 *   fd 0  → clavier (écrit dans le terminal)
 *   fd 1  ← écran (ce que le programme affiche)
 *   fd 3  → commandes de contrôle, une par ligne : « W colonnes lignes » (nouvelle taille)
 *
 * Code de sortie : celui de la commande (128 + signal si elle a été tuée).
 * Compilé par le NDK pour l'APK (libdnpty.so), ou à la volée avec cc sur ordinateur.
 */
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pty.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

static pid_t child = -1;

static void forward(int sig) {
    if (child > 0) kill(-child, sig == SIGTERM ? SIGHUP : sig);
    if (sig == SIGTERM || sig == SIGHUP) {
        if (child > 0) kill(-child, SIGHUP);
        _exit(129);
    }
}

static int write_all(int fd, const char *buf, ssize_t n) {
    while (n > 0) {
        ssize_t w = write(fd, buf, (size_t)n);
        if (w < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN) { struct pollfd p = { fd, POLLOUT, 0 }; poll(&p, 1, 100); continue; }
            return -1;
        }
        buf += w; n -= w;
    }
    return 0;
}

int main(int argc, char **argv) {
    if (argc < 4) {
        fprintf(stderr, "usage : dnpty COLONNES LIGNES COMMANDE [ARGUMENTS...]\n");
        return 2;
    }
    struct winsize ws;
    memset(&ws, 0, sizeof ws);
    ws.ws_col = (unsigned short)atoi(argv[1]);
    ws.ws_row = (unsigned short)atoi(argv[2]);
    if (!ws.ws_col) ws.ws_col = 80;
    if (!ws.ws_row) ws.ws_row = 24;

    int master = -1;
    child = forkpty(&master, NULL, NULL, &ws);
    if (child < 0) { perror("dnpty: forkpty"); return 1; }
    if (child == 0) {
        for (int fd = 3; fd < 64; fd++) close(fd);
        execvp(argv[3], argv + 3);
        fprintf(stderr, "dnpty: %s : %s\r\n", argv[3], strerror(errno));
        _exit(127);
    }

    signal(SIGTERM, forward);
    signal(SIGHUP, forward);
    signal(SIGINT, forward);
    signal(SIGPIPE, SIG_IGN);

    int ctl_open = fcntl(3, F_GETFD) != -1;
    int in_open = 1;
    char buf[16384];
    char ctl[256];
    size_t ctl_len = 0;

    for (;;) {
        struct pollfd fds[3];
        int n = 0;
        fds[n].fd = master; fds[n].events = POLLIN; fds[n].revents = 0; n++;
        int in_i = -1, ctl_i = -1;
        if (in_open) { in_i = n; fds[n].fd = 0; fds[n].events = POLLIN; fds[n].revents = 0; n++; }
        if (ctl_open) { ctl_i = n; fds[n].fd = 3; fds[n].events = POLLIN; fds[n].revents = 0; n++; }
        if (poll(fds, (nfds_t)n, -1) < 0) { if (errno == EINTR) continue; break; }

        if (fds[0].revents & (POLLIN | POLLHUP | POLLERR)) {
            ssize_t r = read(master, buf, sizeof buf);
            if (r > 0) { if (write_all(1, buf, r) < 0) break; }
            else if (r == 0 || (r < 0 && errno != EINTR && errno != EAGAIN)) break; /* EIO : plus personne côté terminal */
        }
        if (in_i >= 0 && (fds[in_i].revents & (POLLIN | POLLHUP | POLLERR))) {
            ssize_t r = read(0, buf, sizeof buf);
            if (r > 0) write_all(master, buf, r);
            else if (r == 0 || (r < 0 && errno != EINTR)) in_open = 0;
        }
        if (ctl_i >= 0 && (fds[ctl_i].revents & (POLLIN | POLLHUP | POLLERR))) {
            ssize_t r = read(3, ctl + ctl_len, sizeof ctl - 1 - ctl_len);
            if (r <= 0) { if (r == 0 || errno != EINTR) ctl_open = 0; continue; }
            ctl_len += (size_t)r;
            char *nl;
            while ((nl = memchr(ctl, '\n', ctl_len)) != NULL) {
                *nl = 0;
                int c = 0, l = 0;
                if (sscanf(ctl, "W %d %d", &c, &l) == 2 && c > 0 && l > 0 && c < 2000 && l < 1000) {
                    ws.ws_col = (unsigned short)c; ws.ws_row = (unsigned short)l;
                    ioctl(master, TIOCSWINSZ, &ws); /* le noyau envoie SIGWINCH au programme */
                }
                size_t used = (size_t)(nl - ctl) + 1;
                memmove(ctl, nl + 1, ctl_len - used);
                ctl_len -= used;
            }
            if (ctl_len >= sizeof ctl - 1) ctl_len = 0;
        }
    }

    int status = 0;
    if (waitpid(child, &status, 0) < 0) return 1;
    if (WIFEXITED(status)) return WEXITSTATUS(status);
    if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
    return 1;
}
