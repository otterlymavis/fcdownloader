import {
  ConfigPlugin,
  createRunOncePlugin,
  withPodfile,
} from '@expo/config-plugins';

const PLUGIN_NAME = 'withPodsDeploymentTarget';
const PLUGIN_VERSION = '1.0.0';
const MARKER = `# ${PLUGIN_NAME}`;
const RN_POST_INSTALL = /^ {4}react_native_post_install\([\s\S]*?^ {4}\)\n/m;

// Some pods declare a minimum iOS version older than Xcode accepts (AsyncStorage's
// resource bundle asks for 13.4; Xcode 27 rejects anything below 15.0). Raise
// those targets to the app's own minimum, which they have to run on anyway.
const RAISE_TARGETS = `
    ${MARKER}
    min_ios = podfile_properties['ios.deploymentTarget'] || '15.1'
    installer.pods_project.targets.each do |target|
      target.build_configurations.each do |build_config|
        current = build_config.build_settings['IPHONEOS_DEPLOYMENT_TARGET']
        if current && Gem::Version.new(current) < Gem::Version.new(min_ios)
          build_config.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] = min_ios
        end
      end
    end
`;

function patchPodfile(contents: string): string {
  if (contents.includes(MARKER)) return contents;
  if (!RN_POST_INSTALL.test(contents)) {
    throw new Error(`${PLUGIN_NAME}: could not find react_native_post_install in Podfile`);
  }
  return contents.replace(RN_POST_INSTALL, (call) => call + RAISE_TARGETS);
}

const withPodsDeploymentTarget: ConfigPlugin = (config) =>
  withPodfile(config, (podfileConfig) => {
    podfileConfig.modResults.contents = patchPodfile(podfileConfig.modResults.contents);
    return podfileConfig;
  });

export default createRunOncePlugin(withPodsDeploymentTarget, PLUGIN_NAME, PLUGIN_VERSION);
