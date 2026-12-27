import { AbilityConstant, UIAbility, Want } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';
import { fileIo as fs } from '@kit.CoreFileKit';
import { HarmonyConfigStore } from '../common/HarmonyConfigStore';

export default class EntryAbility extends UIAbility {
  onCreate(_want: Want, _launchParam: AbilityConstant.LaunchParam): void {
    HarmonyConfigStore.init(this.context);
    this.purgeTempDir('exports');
    this.purgeTempDir('document-preview');
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    windowStage.loadContent('pages/Index', (err) => {
      if (err.code) {
        console.error('Failed to load Index page: %{public}s', JSON.stringify(err));
      }
    });
  }

  onBackground(): void {
    this.purgeTempDir('document-preview');
  }

  onDestroy(): void {
    this.purgeTempDir('exports');
    this.purgeTempDir('document-preview');
  }

  private purgeTempDir(subDir: string): void {
    try {
      const dir = `${this.context.cacheDir}/${subDir}`;
      if (!fs.accessSync(dir)) return;
      const files = fs.listFileSync(dir);
      for (const name of files) {
        try {
          fs.unlinkSync(`${dir}/${name}`);
        } catch {
          // ignore individual cleanup errors
        }
      }
    } catch {
      // ignore missing cache directory
    }
  }
}
