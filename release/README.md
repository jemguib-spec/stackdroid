# DroidNode v1.0.0 — release

Construite depuis `ccr-59de295a-xof2mx` (commit `93d4e67`), tests de bout en bout passés.

| Fichier | Contenu |
|---------|---------|
| `droidnode-v1.0.0.tar.gz` | archive pour Termux / Linux |
| `droidnode-v1.0.0.zip` | même contenu, format zip |
| `SHA256SUMS` | empreintes pour vérifier les archives |
| `BUILD_INFO` | version, commit, date de construction |

## Installation sur le téléphone (Termux)

```sh
pkg install -y nodejs git
tar -xzf droidnode-v1.0.0.tar.gz -C ~ && mv ~/droidnode-v1.0.0 ~/droidnode
sh ~/droidnode/install.sh
```

Vérifier l'archive : `sha256sum -c SHA256SUMS`
