workspace {
  model {
    s = softwareSystem "S" {
      api = container "API" {
        perspectives {
          "Security" "TLS"
          perspective "Ops" {
            description "runbook"
            value "on-call"
            url "https://example.com"
          }
        }
      }
    }
    live = deploymentEnvironment "Live" {
      deploymentNode "N" {
        containerInstance api
      }
    }
  }
}
