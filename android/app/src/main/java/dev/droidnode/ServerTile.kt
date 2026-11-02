package dev.droidnode

import android.graphics.drawable.Icon
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService

/** Tuile des réglages rapides : StackDroid activé ou coupé d'un geste, et le nombre d'apps en ligne. */
class ServerTile : TileService() {
    override fun onStartListening() { render() }

    override fun onClick() {
        if (NodeService.running) NodeService.stop(this) else NodeService.start(this)
        // l'état réel arrive juste après (le service démarre ou s'arrête)
        qsTile?.let { it.state = if (NodeService.running) Tile.STATE_INACTIVE else Tile.STATE_ACTIVE; it.updateTile() }
    }

    private fun render() {
        val t = qsTile ?: return
        t.label = "StackDroid"
        t.icon = Icon.createWithResource(this, R.drawable.ic_notification)
        t.state = if (NodeService.running) Tile.STATE_ACTIVE else Tile.STATE_INACTIVE
        if (Build.VERSION.SDK_INT >= 29) {
            t.subtitle = if (NodeService.running) summaryText(Watcher.lastSummary).replace(" en ligne", "") else "Arrêté"
        }
        t.updateTile()
    }
}
