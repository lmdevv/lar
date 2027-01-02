Pod::Spec.new do |s|
  s.name           = 'KeyPresses'
  s.version        = '1.0.0'
  s.summary        = 'Hears the arrows, Space, and Escape of a keyboard for the Lar Photos viewer.'
  s.license        = 'MIT'
  s.author         = 'Lar Photos'
  s.homepage       = 'https://github.com/lmdevv/lar'
  s.platforms      = { :ios => '17.0' }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.source_files = '**/*.swift'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES'
  }
end
