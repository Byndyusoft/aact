workspace {
  !const ORG "Acme Corp, Ltd"
  !const TECH C#
  !var LIST "a,b"
  model {
    org = softwareSystem ${ORG} "Sells things" {
      api = container "${ORG} API" ${ORG} ${TECH} ${LIST}
      web = container web-${TECH}
    }
    web -> api ${ORG} ${TECH}
  }
}
