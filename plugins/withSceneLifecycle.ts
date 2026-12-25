import {
  ConfigPlugin,
  createRunOncePlugin,
  withAppDelegate,
  withInfoPlist,
} from '@expo/config-plugins';

const PLUGIN_NAME = 'withSceneLifecycle';
const PLUGIN_VERSION = '1.0.0';

// iOS 27 refuses to launch apps built with its SDK unless they use the UIScene
// lifecycle, which the Expo SDK 55 template does not. Drop this plugin once the
// project is on an Expo version that adopts scenes itself.

const START_IN_APP_DELEGATE = `    window = UIWindow(frame: UIScreen.main.bounds)
    factory.startReactNative(
      withModuleName: "main",
      in: window,
      launchOptions: launchOptions)
`;

const STARTED_BY_SCENE = `    // React Native is started by SceneDelegate once the window scene connects.
`;

const SCENE_DELEGATE = `
class SceneDelegate: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?

  private var appDelegate: AppDelegate? {
    UIApplication.shared.delegate as? AppDelegate
  }

  func scene(
    _ scene: UIScene,
    willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    guard let windowScene = scene as? UIWindowScene, let appDelegate = appDelegate else { return }
    let previousRoot = appDelegate.window?.rootViewController
    let window = UIWindow(windowScene: windowScene)
    self.window = window
    appDelegate.window = window

    if let previousRoot = previousRoot {
      // iOS may drop a backgrounded scene and connect a new one later; keep the
      // running app instead of starting a second copy of it.
      window.rootViewController = previousRoot
      window.makeKeyAndVisible()
    } else {
      // A link that launches the app arrives here, not in the app delegate's
      // launch options, which is where Linking.getInitialURL() looks for it.
      var launchOptions: [UIApplication.LaunchOptionsKey: Any] = [:]
      if let url = connectionOptions.urlContexts.first?.url {
        launchOptions[.url] = url
      }
      appDelegate.reactNativeFactory?.startReactNative(
        withModuleName: "main",
        in: window,
        launchOptions: launchOptions)
    }

    self.scene(scene, openURLContexts: connectionOptions.urlContexts)
    connectionOptions.userActivities.forEach { self.scene(scene, continue: $0) }
  }

  // Links go through the app delegate, which already passes them on to React
  // Native and Expo; calling those here as well would deliver each link twice.
  func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
    for context in URLContexts {
      var options: [UIApplication.OpenURLOptionsKey: Any] = [.openInPlace: context.options.openInPlace]
      options[.sourceApplication] = context.options.sourceApplication
      options[.annotation] = context.options.annotation
      _ = appDelegate?.application(UIApplication.shared, open: context.url, options: options)
    }
  }

  func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
    _ = appDelegate?.application(UIApplication.shared, continue: userActivity, restorationHandler: { _ in })
  }
}
`;

function patchAppDelegate(contents: string): string {
  if (contents.includes('class SceneDelegate:')) return contents;
  if (!contents.includes(START_IN_APP_DELEGATE)) {
    throw new Error(`${PLUGIN_NAME}: could not find the React Native startup code in AppDelegate`);
  }
  return contents.replace(START_IN_APP_DELEGATE, STARTED_BY_SCENE).trimEnd() + '\n' + SCENE_DELEGATE;
}

const withSceneLifecycle: ConfigPlugin = (config) => {
  config = withInfoPlist(config, (plistConfig) => {
    plistConfig.modResults.UIApplicationSceneManifest = {
      UIApplicationSupportsMultipleScenes: false,
      UISceneConfigurations: {
        UIWindowSceneSessionRoleApplication: [
          {
            UISceneConfigurationName: 'Default Configuration',
            UISceneDelegateClassName: '$(PRODUCT_MODULE_NAME).SceneDelegate',
          },
        ],
      },
    };
    return plistConfig;
  });

  return withAppDelegate(config, (delegateConfig) => {
    delegateConfig.modResults.contents = patchAppDelegate(delegateConfig.modResults.contents);
    return delegateConfig;
  });
};

export default createRunOncePlugin(withSceneLifecycle, PLUGIN_NAME, PLUGIN_VERSION);
